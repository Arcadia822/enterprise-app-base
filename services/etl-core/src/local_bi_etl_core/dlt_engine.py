"""Format-neutral `dlt` (dlthub) ETL pipeline engine wrapped with platform Quality Gates,
ObjectStorageAdapter, and atomic ControlPlanePointerStore.

Operates cleanly under BOTH:
- Full `dlt` runtime (`dlt.pipeline(...)` + `@dlt.resource(...)` extract/normalize/load)
- Pure-stdlib fallback (`python3 -m unittest` without `dlt` installed), executing the same
  SourceProvider -> Transform/Gates -> TargetProvider lifecycle natively.
"""

from __future__ import annotations

import datetime as dt
import importlib
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Any, Iterable, Literal, Mapping, Sequence

from .control_plane import ControlPlanePointerStore, validate_lake_identifier
from .gates import (
    Gate1SourcesGate,
    Gate2ContractsGate,
    Gate3DriftConfig,
    Gate3RowDriftGate,
    Gate4MappingConfig,
    Gate4MappingGate,
    GateRunner,
)
from .object_storage import ObjectStorageAdapter
from .protocols import (
    EtlDomainPack,
    GateEvaluationContext,
    GateOutcome,
    GatePolicyConfig,
    LakeContext,
    QualityGate,
)
from .providers import (
    FeishuBitableSourceProvider,
    SourceExtractContext,
    SourceProviderRegistry,
    TargetProviderRegistry,
    TargetWriteContext,
    TargetWriteReceipt,
    create_default_source_registry,
    create_default_target_registry,
)

TZ_UTC8 = dt.timezone(dt.timedelta(hours=8))
DltRuntimeMode = Literal["auto", "require", "native"]
WriteDisposition = Literal["replace", "append", "merge"]


class DltRuntimeUnavailableError(ImportError):
    """Raised when `use_dlt_runtime='require'` is requested but `dlt` is not installed."""


def _try_import_dlt() -> Any | None:
    try:
        return importlib.import_module("dlt")
    except ImportError:
        return None


def is_dlt_available() -> bool:
    """Return True if the `dlt` library is importable in the current Python environment."""
    return _try_import_dlt() is not None


def get_dlt_version() -> str | None:
    """Return installed `dlt.__version__` string, or None when `dlt` is not installed."""
    mod = _try_import_dlt()
    if mod is None:
        return None
    return str(getattr(mod, "__version__", "unknown"))


def build_feishu_dlt_resource(
    *,
    domain_id: str,
    table_slugs: Sequence[str] | None = None,
    source_adapter: Any = None,
    registry: Any = None,
    table_slug_to_id: Mapping[str, str] | None = None,
    app_token: str | None = None,
    is_synthetic: bool = False,
    dlt_module: Any = None,
) -> list[Any]:
    """Lazily construct `@dlt.resource` objects backed by the optional Feishu Bitable connector.

    `feishu_bitable_kit` is NEVER imported until this function is invoked.
    """
    provider = FeishuBitableSourceProvider()
    ctx = SourceExtractContext(
        domain_id=domain_id,
        table_slugs=table_slugs,
        is_synthetic=is_synthetic,
        options={
            "source_adapter": source_adapter,
            "registry": registry,
            "table_slug_to_id": table_slug_to_id,
            "app_token": app_token,
        },
    )
    eff_dlt = dlt_module if dlt_module is not None else _try_import_dlt()
    return provider.to_dlt_resources(ctx, dlt_module=eff_dlt)


@dataclass(frozen=True)
class DltPipelineConfig:
    domain_id: str
    source_provider: str = "local-json"
    target_provider: str = "filesystem-parquet"
    pipeline_name: str | None = None
    dataset_name: str | None = None
    write_disposition: WriteDisposition = "replace"
    dev_mode: bool = False
    use_dlt_runtime: DltRuntimeMode = "auto"

    def effective_pipeline_name(self) -> str:
        raw = self.pipeline_name or f"etl_{self.domain_id.replace('-', '_')}"
        return raw.strip()

    def effective_dataset_name(self) -> str:
        raw = self.dataset_name or self.domain_id.replace("-", "_")
        return raw.strip()


@dataclass(frozen=True)
class DltRunReport:
    ok: bool
    domain_id: str
    data_version: str
    source_provider: str
    target_provider: str
    runtime_engine: Literal["dlt", "native"]
    dlt_version: str | None
    gates: list[GateOutcome]
    gates_passed: bool
    blocked_stage: str | None
    table_row_counts: dict[str, int]
    dry_run: bool
    target_receipt: TargetWriteReceipt | None = None
    pointer: dict[str, Any] | None = None
    dlt_load_info: dict[str, Any] | None = None
    metadata: dict[str, Any] = field(default_factory=dict)

    def to_dict(self) -> dict[str, Any]:
        return {
            "ok": self.ok,
            "domain_id": self.domain_id,
            "data_version": self.data_version,
            "source_provider": self.source_provider,
            "target_provider": self.target_provider,
            "runtime_engine": self.runtime_engine,
            "dlt_version": self.dlt_version,
            "gates_passed": self.gates_passed,
            "blocked_stage": self.blocked_stage,
            "gates": [asdict(g) for g in self.gates],
            "table_row_counts": dict(self.table_row_counts),
            "dry_run": self.dry_run,
            "target_receipt": asdict(self.target_receipt) if self.target_receipt is not None else None,
            "pointer": dict(self.pointer) if self.pointer is not None else None,
            "dlt_load_info": dict(self.dlt_load_info) if self.dlt_load_info is not None else None,
            "metadata": dict(self.metadata),
        }


class DltPipelineEngine:
    """Format-neutral ETL engine orchestrating SourceProvider -> Transform/Gates -> dlt/TargetProvider."""

    def __init__(
        self,
        *,
        source_registry: SourceProviderRegistry | None = None,
        target_registry: TargetProviderRegistry | None = None,
        extra_gates: Sequence[QualityGate] = (),
        gate_policy: GatePolicyConfig | None = None,
        dlt_module: Any = None,
    ) -> None:
        self.source_registry = source_registry or create_default_source_registry()
        self.target_registry = target_registry or create_default_target_registry()
        self._extra_gates = tuple(extra_gates)
        self._gate_policy = gate_policy
        self._injected_dlt = dlt_module

    def _resolve_dlt_module(self, mode: DltRuntimeMode) -> Any | None:
        if mode == "native":
            return None
        dlt_mod = self._injected_dlt if self._injected_dlt is not None else _try_import_dlt()
        if mode == "require" and dlt_mod is None:
            raise DltRuntimeUnavailableError(
                "dlt runtime required (`use_dlt_runtime='require'`) but `dlt` is not installed; "
                "install via `uv sync` or `pip install 'dlt>=1.8.0'`"
            )
        return dlt_mod

    def _build_gate_runner(
        self,
        pack: EtlDomainPack | None,
    ) -> GateRunner:
        policy = self._gate_policy
        if policy is None and pack is not None:
            get_policy = getattr(pack, "get_gate_policy_config", None)
            if callable(get_policy):
                policy = get_policy()

        drift_cfg = (
            policy.drift_config
            if policy is not None and isinstance(policy.drift_config, Gate3DriftConfig)
            else Gate3DriftConfig(
                optional_empty_tables=policy.optional_empty_tables if policy else (),
                allow_empty_in_onboarding=bool(policy.allow_empty_in_onboarding) if policy else False,
            )
        )
        mapping_checks: tuple[Gate4MappingConfig, ...] = (
            tuple(policy.mapping_checks) if policy and policy.mapping_checks else ()
        )
        runner = GateRunner(
            [
                Gate1SourcesGate(policy),
                Gate2ContractsGate(policy),
                Gate3RowDriftGate(drift_cfg),
                Gate4MappingGate(mapping_checks),
            ]
        )
        if pack is not None:
            get_gates = getattr(pack, "get_quality_gates", None)
            if callable(get_gates):
                runner.register_many(get_gates())
        runner.register_many(self._extra_gates)
        return runner

    @staticmethod
    def _wrap_output_as_dlt_resources(
        tables: Mapping[str, Sequence[Mapping[str, Any]]],
        *,
        dlt_mod: Any,
        write_disposition: WriteDisposition,
    ) -> list[Any]:
        resources: list[Any] = []
        for table_name, raw_rows in sorted(tables.items()):
            rows = [dict(r) for r in raw_rows]
            safe_name = table_name.replace("/", "_")

            def _make_gen(data: list[dict[str, Any]]) -> Any:
                def _gen() -> Iterable[dict[str, Any]]:
                    yield from data
                return _gen

            resources.append(
                dlt_mod.resource(
                    _make_gen(rows),
                    name=safe_name,
                    write_disposition=write_disposition,
                )
            )
        return resources

    def run(
        self,
        config: DltPipelineConfig,
        *,
        pack: EtlDomainPack | None = None,
        source_dir: Path | None = None,
        table_slugs: Sequence[str] | None = None,
        source_options: Mapping[str, Any] | None = None,
        target_options: Mapping[str, Any] | None = None,
        lake_root: Path | None = None,
        output_dir: Path | None = None,
        storage: ObjectStorageAdapter | None = None,
        pointer_store: ControlPlanePointerStore | None = None,
        data_version: str | None = None,
        promote: bool = True,
        dry_run: bool = False,
        is_synthetic: bool = True,
    ) -> DltRunReport:
        clean_domain = validate_lake_identifier(config.domain_id, "domain_id")
        version = data_version or dt.datetime.now(TZ_UTC8).strftime("%Y%m%d-%H%M%S")
        validate_lake_identifier(version, "data_version")

        src_provider = self.source_registry.get(config.source_provider)
        tgt_provider = self.target_registry.get(config.target_provider)
        dlt_mod = self._resolve_dlt_module(config.use_dlt_runtime)

        extract_ctx = SourceExtractContext(
            domain_id=clean_domain,
            table_slugs=table_slugs,
            source_dir=source_dir,
            is_synthetic=is_synthetic,
            options=dict(source_options or {}),
        )
        batches = src_provider.extract(extract_ctx)
        source_tables: dict[str, list[dict[str, Any]]] = {
            name: list(batch.rows) for name, batch in batches.items()
        }

        lake_ctx = LakeContext(
            domain_id=clean_domain,
            data_version=version,
            source_dir=source_dir,
            source_tables=source_tables,
            is_synthetic=is_synthetic,
            source_mode=src_provider.descriptor.provider_id,
        )

        expected_tables = list(table_slugs) if table_slugs else sorted(source_tables.keys())
        gate_runner = self._build_gate_runner(pack)
        gate_ctx = GateEvaluationContext(
            lake_ctx=lake_ctx,
            expected_tables=expected_tables,
            current_row_counts={k: len(v) for k, v in source_tables.items()},
        )

        pre_outcomes = gate_runner.run_stage("pre_transform", gate_ctx)
        pre_failed = [g for g in pre_outcomes if not g.passed and g.severity == "blocking"]
        if pre_failed:
            return DltRunReport(
                ok=False,
                domain_id=clean_domain,
                data_version=version,
                source_provider=src_provider.descriptor.provider_id,
                target_provider=tgt_provider.descriptor.provider_id,
                runtime_engine="native",
                dlt_version=str(getattr(dlt_mod, "__version__", "")) if dlt_mod else None,
                gates=pre_outcomes,
                gates_passed=False,
                blocked_stage="pre_transform",
                table_row_counts={k: len(v) for k, v in source_tables.items()},
                dry_run=dry_run,
            )

        output_tables: dict[str, list[dict[str, Any]]]
        artifact_schemas = None
        if pack is not None:
            dwd = pack.transform_dwd(lake_ctx)
            lake_ctx.dwd_result = dwd
            ads = pack.build_ads(lake_ctx)
            lake_ctx.ads_result = ads
            output_tables = {k: list(v) for k, v in ads.artifacts.items()}
            if dwd.active_rows:
                output_tables.setdefault("dwd/active_rows", list(dwd.active_rows))
            get_schemas = getattr(pack, "get_artifact_schemas", None)
            if callable(get_schemas):
                artifact_schemas = get_schemas()
        else:
            output_tables = {k: list(v) for k, v in source_tables.items()}

        post_outcomes = gate_runner.run_stage("post_transform", gate_ctx)
        all_gates = pre_outcomes + post_outcomes
        post_failed = [g for g in post_outcomes if not g.passed and g.severity == "blocking"]
        if post_failed:
            return DltRunReport(
                ok=False,
                domain_id=clean_domain,
                data_version=version,
                source_provider=src_provider.descriptor.provider_id,
                target_provider=tgt_provider.descriptor.provider_id,
                runtime_engine="native",
                dlt_version=str(getattr(dlt_mod, "__version__", "")) if dlt_mod else None,
                gates=all_gates,
                gates_passed=False,
                blocked_stage="post_transform",
                table_row_counts={k: len(v) for k, v in output_tables.items()},
                dry_run=dry_run,
            )

        write_ctx = TargetWriteContext(
            domain_id=clean_domain,
            data_version=version,
            lake_root=lake_root,
            output_dir=output_dir,
            storage=storage,
            pointer_store=pointer_store,
            promote=promote,
            dry_run=dry_run,
            is_synthetic=is_synthetic,
            source_mode=src_provider.descriptor.provider_id,
            write_disposition=config.write_disposition,
            artifact_schemas=artifact_schemas,
            options=dict(target_options or {}),
        )

        dest_spec = tgt_provider.destination_spec(write_ctx)
        can_use_dlt = (
            dlt_mod is not None
            and not dry_run
            and tgt_provider.descriptor.dlt_destination is not None
            and hasattr(dlt_mod, "pipeline")
            and hasattr(dlt_mod, "resource")
        )

        dlt_load_summary: dict[str, Any] | None = None
        runtime_engine: Literal["dlt", "native"] = "native"

        if can_use_dlt:
            runtime_engine = "dlt"
            resources = self._wrap_output_as_dlt_resources(
                output_tables,
                dlt_mod=dlt_mod,
                write_disposition=config.write_disposition,
            )
            destination_arg: Any = dest_spec["destination"]
            dest_kwargs = dict(dest_spec.get("destination_kwargs") or {})
            if dest_kwargs and hasattr(dlt_mod, "destinations") and hasattr(
                dlt_mod.destinations, str(destination_arg)
            ):
                dest_factory = getattr(dlt_mod.destinations, str(destination_arg))
                destination_arg = dest_factory(**dest_kwargs)

            pipeline = dlt_mod.pipeline(
                pipeline_name=config.effective_pipeline_name(),
                destination=destination_arg,
                dataset_name=config.effective_dataset_name(),
                dev_mode=config.dev_mode,
            )
            run_kwargs: dict[str, Any] = {"write_disposition": config.write_disposition}
            if dest_spec.get("loader_file_format"):
                run_kwargs["loader_file_format"] = dest_spec["loader_file_format"]
            load_info = pipeline.run(resources, **run_kwargs)
            dlt_load_summary = {
                "pipeline_name": config.effective_pipeline_name(),
                "dataset_name": config.effective_dataset_name(),
                "destination": dest_spec["destination"],
                "loader_file_format": dest_spec.get("loader_file_format"),
                "has_failed_jobs": bool(getattr(load_info, "has_failed_jobs", False)),
                "loads_ids": list(getattr(load_info, "loads_ids", ()) or ()),
            }
            if dlt_load_summary["has_failed_jobs"]:
                return DltRunReport(
                    ok=False,
                    domain_id=clean_domain,
                    data_version=version,
                    source_provider=src_provider.descriptor.provider_id,
                    target_provider=tgt_provider.descriptor.provider_id,
                    runtime_engine="dlt",
                    dlt_version=str(getattr(dlt_mod, "__version__", "unknown")),
                    gates=all_gates,
                    gates_passed=True,
                    blocked_stage="dlt_load",
                    table_row_counts={k: len(v) for k, v in output_tables.items()},
                    dry_run=dry_run,
                    dlt_load_info=dlt_load_summary,
                )

            # When control-plane atomic publishing is also requested alongside dlt, materialize & commit
            if pointer_store is not None or storage is not None:
                receipt = tgt_provider.load(output_tables, write_ctx)
            else:
                receipt = TargetWriteReceipt(
                    provider_id=tgt_provider.descriptor.provider_id,
                    target_format=str(
                        dest_spec.get("loader_file_format") or tgt_provider.descriptor.formats[0]
                    ),
                    domain_id=clean_domain,
                    data_version=version,
                    table_row_counts={k: len(v) for k, v in output_tables.items()},
                    committed=True,
                    location=str(dest_kwargs.get("bucket_url") or dest_spec["destination"]),
                    metadata={"dlt_load_info": dlt_load_summary},
                )
        else:
            receipt = tgt_provider.load(output_tables, write_ctx)

        return DltRunReport(
            ok=True,
            domain_id=clean_domain,
            data_version=version,
            source_provider=src_provider.descriptor.provider_id,
            target_provider=tgt_provider.descriptor.provider_id,
            runtime_engine=runtime_engine,
            dlt_version=str(getattr(dlt_mod, "__version__", "unknown")) if dlt_mod else None,
            gates=all_gates,
            gates_passed=True,
            blocked_stage=None,
            table_row_counts={k: len(v) for k, v in output_tables.items()},
            dry_run=dry_run,
            target_receipt=receipt,
            pointer=receipt.pointer,
            dlt_load_info=dlt_load_summary,
        )


__all__ = [
    "DltPipelineConfig",
    "DltPipelineEngine",
    "DltRunReport",
    "DltRuntimeMode",
    "DltRuntimeUnavailableError",
    "WriteDisposition",
    "build_feishu_dlt_resource",
    "get_dlt_version",
    "is_dlt_available",
]
