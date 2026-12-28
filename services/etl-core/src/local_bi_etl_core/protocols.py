from __future__ import annotations

import datetime as dt
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Literal, Mapping, Protocol, Sequence, runtime_checkable

from feishu_bitable_kit import (
    BindingValidationSummary,
    FieldBindingRegistry,
    TableSnapshot,
    TableSyncSpec,
    UpstreamTableSource,
)

from .parquet import ParquetColumnSpec

GateStage = Literal["pre_transform", "post_transform"]
GateSeverity = Literal["blocking", "warning"]
ReportScope = Literal["executive", "department"]
WarmupTier = Literal[1, 2, 3]


@dataclass(frozen=True)
class WarmupSliceTierSpec:
    slice_name: str
    tier: WarmupTier
    priority: int = 1
    artifact: str | None = None
    edge_cacheable: bool = True
    formats: tuple[str, ...] = ("parquet",)


@dataclass(frozen=True)
class BitableSchemaSpec:
    schema_path: str
    bindings_table: str = "control.etl_bitable_field_binding"
    bindings_path: str | None = None


@dataclass(frozen=True)
class GateOutcome:
    gate_name: str
    passed: bool
    detail: str
    metrics: dict[str, Any] = field(default_factory=dict)
    stage: GateStage = "pre_transform"
    severity: GateSeverity = "blocking"
    issues: list[dict[str, Any]] = field(default_factory=list)


@dataclass(frozen=True)
class GatePolicyConfig:
    required_tables: tuple[str, ...] | None = None
    optional_empty_tables: tuple[str, ...] = ()
    allow_empty_in_onboarding: bool = False
    max_source_age_seconds: int | None = None
    not_null_columns: dict[str, tuple[str, ...]] = field(default_factory=dict)
    primary_key_columns: dict[str, tuple[str, ...]] = field(default_factory=dict)
    referential_checks: tuple[tuple[str, str, str, str], ...] = ()
    drift_config: Any = None
    mapping_checks: tuple[Any, ...] = ()


@dataclass(frozen=True)
class DwdResult:
    active_rows: list[dict[str, Any]]
    excluded_rows: list[dict[str, Any]]
    metadata: dict[str, Any] = field(default_factory=dict)


@dataclass(frozen=True)
class AdsResult:
    artifacts: dict[str, list[dict[str, Any]]]
    taxonomy: dict[str, Any] | None = None


@dataclass(frozen=True)
class ReportPayload:
    target_key: str
    title: str
    summary: dict[str, Any]
    report_scope: ReportScope = "department"
    report_type: Literal["DAILY", "MTD"] = "DAILY"
    report_date: str = ""
    data_cutoff_date: str = ""
    is_fallback_yesterday: bool = False
    is_synthetic: bool = True
    rendered_zh: str = ""
    rendered_en: str = ""
    audience_tags: tuple[str, ...] = ()
    metadata: dict[str, Any] = field(default_factory=dict)


@dataclass
class LakeContext:
    domain_id: str
    data_version: str
    source_dir: Path | None
    source_tables: dict[str, list[dict[str, Any]]]
    dwd_result: DwdResult | None = None
    ads_result: AdsResult | None = None
    is_synthetic: bool = True
    source_mode: str = "local-synthetic"
    schema_validation: BindingValidationSummary | None = None
    org_directory: dict[str, Any] | None = None


@dataclass
class GateEvaluationContext:
    lake_ctx: LakeContext
    expected_tables: Sequence[str]
    current_row_counts: dict[str, int]
    historical_audits: Sequence[Any] = ()
    snapshots: Mapping[str, TableSnapshot] | None = None
    registry: FieldBindingRegistry | None = None
    table_slug_to_id: Mapping[str, str] | None = None
    require_live_type: bool = False
    reference_time: dt.datetime | None = None
    batch_id: str | None = None


@runtime_checkable
class QualityGate(Protocol):
    gate_name: str
    stage: GateStage
    severity: GateSeverity

    def evaluate(self, ctx: GateEvaluationContext) -> GateOutcome: ...


@runtime_checkable
class EtlDomainPack(Protocol):
    """Lightweight core ETL domain pack protocol (bitable_schema and lakehouse slices are optional facets)."""

    domain_id: str

    def transform_dwd(self, ctx: LakeContext) -> DwdResult: ...

    def build_ads(self, ctx: LakeContext) -> AdsResult: ...

    def render_daily_reports(self, ctx: LakeContext, report_date: str) -> Sequence[ReportPayload]: ...


@runtime_checkable
class BitableEtlFacet(Protocol):
    """Optional capability facet for domain packs ingesting from Feishu Bitable."""

    bitable_schema: BitableSchemaSpec


@runtime_checkable
class LakehouseSlicesFacet(Protocol):
    """Optional capability facet for domain packs materializing lakehouse Parquet slices."""

    lake_artifacts: Sequence[str]
    prewarm_slices: Sequence[str]


def has_lakehouse_slices_facet(pack: Any) -> bool:
    """Return True when a domain pack declares non-empty lakehouse artifacts or prewarm slices."""
    if not isinstance(pack, LakehouseSlicesFacet):
        return False
    artifacts = getattr(pack, "lake_artifacts", None)
    prewarm = getattr(pack, "prewarm_slices", None)
    has_artifacts = (
        isinstance(artifacts, Sequence)
        and not isinstance(artifacts, (str, bytes, bytearray))
        and len(artifacts) > 0
    )
    has_prewarm = (
        isinstance(prewarm, Sequence)
        and not isinstance(prewarm, (str, bytes, bytearray))
        and len(prewarm) > 0
    )
    return has_artifacts or has_prewarm


@runtime_checkable
class BatchObservabilityFacet(Protocol):
    """Optional capability facet for domain packs declaring batch ETL quality gates."""

    def get_quality_gates(self) -> Sequence[QualityGate]: ...


@runtime_checkable
class TargetedReportDomainPack(EtlDomainPack, Protocol):
    """Optional extension for domain packs building audience-scoped daily/MTD reports."""

    def build_targeted_reports(
        self,
        ctx: LakeContext,
        report_date: str,
        *,
        is_fallback_yesterday: bool = False,
        data_cutoff_date: str | None = None,
        audience_config: Any = None,
    ) -> Sequence[ReportPayload]: ...


@runtime_checkable
class PluggableGatesDomainPack(EtlDomainPack, Protocol):
    """Optional extension for domain packs providing domain-specific quality gate plugins."""

    def get_quality_gates(self) -> Sequence[QualityGate]: ...


@runtime_checkable
class LegacyReconcileDomainPack(Protocol):
    """Optional legacy hook for domain packs exposing run_gate5_reconciliation."""

    def run_gate5_reconciliation(self, ctx: LakeContext) -> GateOutcome: ...


@runtime_checkable
class BindableEtlDomainPack(EtlDomainPack, Protocol):
    """Optional extension for domain packs providing immutable field_id bindings."""

    def get_binding_registry(
        self,
        bindings_path: Path | str | None = None,
        app_token: str | None = None,
    ) -> tuple[FieldBindingRegistry, dict[str, str]]: ...


@runtime_checkable
class WarmupDomainPack(EtlDomainPack, Protocol):
    """Optional extension for domain packs declaring 3-tier slice pre-warming metadata."""

    def get_warmup_tiers(self) -> Sequence[WarmupSliceTierSpec]: ...


@runtime_checkable
class TaxonomyDomainPack(EtlDomainPack, Protocol):
    """Optional extension for domain packs building a dynamic dataset taxonomy manifest."""

    def build_dataset_taxonomy(self, ctx: LakeContext) -> dict[str, Any]: ...


@runtime_checkable
class ArtifactSchemaDomainPack(EtlDomainPack, Protocol):
    """Optional extension for domain packs declaring explicit Parquet column schemas."""

    def get_artifact_schemas(self) -> Mapping[str, Sequence[ParquetColumnSpec]]: ...


@runtime_checkable
class IncrementalDomainPack(EtlDomainPack, Protocol):
    """Optional extension for domain packs declaring table-level incremental sync specs."""

    def get_incremental_table_specs(self) -> Sequence[TableSyncSpec]: ...


__all__ = [
    "AdsResult",
    "ArtifactSchemaDomainPack",
    "BatchObservabilityFacet",
    "BindableEtlDomainPack",
    "BindingValidationSummary",
    "BitableEtlFacet",
    "BitableSchemaSpec",
    "DwdResult",
    "EtlDomainPack",
    "FieldBindingRegistry",
    "GateEvaluationContext",
    "GateOutcome",
    "GatePolicyConfig",
    "GateSeverity",
    "GateStage",
    "IncrementalDomainPack",
    "LakeContext",
    "LakehouseSlicesFacet",
    "LegacyReconcileDomainPack",
    "PluggableGatesDomainPack",
    "QualityGate",
    "ReportPayload",
    "ReportScope",
    "TableSnapshot",
    "TargetedReportDomainPack",
    "TaxonomyDomainPack",
    "UpstreamTableSource",
    "WarmupDomainPack",
    "WarmupSliceTierSpec",
    "WarmupTier",
    "has_lakehouse_slices_facet",
]
