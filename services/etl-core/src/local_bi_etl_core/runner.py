from __future__ import annotations

import calendar
import datetime as dt
import json
import logging
import os
import uuid
from dataclasses import asdict, dataclass, field, replace
from pathlib import Path
from typing import Any, Literal, Mapping, Sequence

from feishu_bitable_kit import (
    BindingValidationSummary,
    DateWindow,
    FieldBindingRegistry,
    LocalJsonSourceAdapter,
    TableExtractStats,
    TableSnapshot,
    TableSyncSpec,
    UpstreamTableSource,
)

from .alerts import AlertEvent, AlertNotifier, sanitize_sensitive_text
from .control_plane import (
    BatchAuditRecord,
    BatchAuditStatus,
    BatchAuditStore,
    ControlPlanePointerStore,
    FileControlPlanePointerStore,
)
from .gates import (
    ENV_GATE1_ALLOW_EMPTY_IN_ONBOARDING,
    ENV_GATE1_OPTIONAL_EMPTY_TABLES,
    Gate1SourcesGate,
    Gate2ContractsGate,
    Gate3DriftConfig,
    Gate3RowDriftGate,
    Gate4MappingConfig,
    Gate4MappingGate,
    GateRunner,
    evaluate_gate1_sources,
    evaluate_gate2_field_bindings,
)
from .incremental import (
    IncrementalCheckpoint,
    IncrementalRunSummary,
    IncrementalStateStore,
    IncrementalSyncOptions,
    ResolvedSyncPlan,
    SyncMode,
    TableMergePlan,
    build_next_checkpoint,
    merge_table_partitions,
    resolve_sync_plan,
)
from .object_storage import (
    LocalFilesystemObjectStorageAdapter,
    ObjectStorageAdapter,
    ObjectStorageError,
)
from .parquet import DEFAULT_PARQUET_COMPRESSION, ParquetColumnSpec
from .partitioned_lake import NULL_PARTITION_MONTH
from .protocols import (
    EtlDomainPack,
    GateEvaluationContext,
    GateOutcome,
    GatePolicyConfig,
    GateSeverity,
    GateStage,
    LakeContext,
    QualityGate,
    ReportPayload,
)
from .publisher import LakePublisher

TZ_UTC8 = dt.timezone(dt.timedelta(hours=8))
_VALID_SOURCE_MODES = ("local-synthetic", "feishu-bitable")
_LOGGER = logging.getLogger("local_bi_etl_core.runner")


@dataclass(frozen=True)
class PipelineRunReport:
    domain_id: str
    data_version: str
    dry_run: bool
    gates: list[GateOutcome]
    gates_passed: bool
    active_rows: int
    excluded_rows: int
    artifact_count: int
    report_count: int
    pointer: dict[str, Any] | None
    source_mode: str = "local-synthetic"
    is_synthetic: bool = True
    schema_validation: BindingValidationSummary | None = None
    batch_id: str = ""
    retained_version: str | None = None
    fallback_to_retained: bool = False
    blocked_stage: str | None = None
    alerts: list[AlertEvent] = field(default_factory=list)
    audit_record: BatchAuditRecord | None = None
    reports: list[ReportPayload] = field(default_factory=list)
    taxonomy_manifest: dict[str, Any] | None = None
    incremental_summary: IncrementalRunSummary | None = None
    partitions_manifest: dict[str, Any] | None = None


class _LegacyReconcileGate:
    """Adapter wrapping legacy pack.run_gate5_reconciliation(ctx) into QualityGate."""

    gate_name = "gate5_reconciliation"
    stage: GateStage = "post_transform"
    severity: GateSeverity = "blocking"

    def __init__(self, pack: Any) -> None:
        self._pack = pack

    def evaluate(self, ctx: GateEvaluationContext) -> GateOutcome:
        outcome = self._pack.run_gate5_reconciliation(ctx.lake_ctx)
        return replace(outcome, stage="post_transform")


class PipelineRunner:
    """Orchestrate the standard extract -> DWD -> ADS -> gates -> publish -> pointer swap flow."""

    def __init__(
        self,
        pack: EtlDomainPack,
        *,
        extra_gates: Sequence[QualityGate] = (),
        alert_notifier: AlertNotifier | None = None,
        drift_config: Gate3DriftConfig | None = None,
        gate_policy: GatePolicyConfig | None = None,
    ) -> None:
        self.pack = pack
        self._extra_gates = tuple(extra_gates)
        self._alert_notifier = alert_notifier
        self._drift_config = drift_config
        self._gate_policy = gate_policy

    def _effective_policy(self) -> GatePolicyConfig | None:
        if self._gate_policy is not None:
            return self._gate_policy
        get_policy = getattr(self.pack, "get_gate_policy_config", None)
        if callable(get_policy):
            return get_policy()
        return None

    def _resolve_artifact_schemas(self) -> Mapping[str, Sequence[ParquetColumnSpec]] | None:
        get_schemas = getattr(self.pack, "get_artifact_schemas", None)
        if callable(get_schemas):
            return get_schemas()
        raw_attr = getattr(self.pack, "artifact_schemas", None)
        if callable(raw_attr):
            return raw_attr()
        if isinstance(raw_attr, Mapping):
            return raw_attr
        return None

    def _build_gate_runner(self) -> tuple[GateRunner, Gate2ContractsGate]:
        policy = self._effective_policy()
        drift_cfg = self._drift_config
        if drift_cfg is None and policy is not None and isinstance(policy.drift_config, Gate3DriftConfig):
            drift_cfg = policy.drift_config
        if drift_cfg is None:
            drift_cfg = Gate3DriftConfig(
                optional_empty_tables=(
                    policy.optional_empty_tables if policy is not None else ()
                ),
                allow_empty_in_onboarding=(
                    bool(policy.allow_empty_in_onboarding) if policy is not None else False
                ),
            )
        elif policy is not None:
            updates: dict[str, Any] = {}
            if policy.optional_empty_tables and not drift_cfg.optional_empty_tables:
                updates["optional_empty_tables"] = policy.optional_empty_tables
            if policy.allow_empty_in_onboarding and not drift_cfg.allow_empty_in_onboarding:
                updates["allow_empty_in_onboarding"] = True
            if updates:
                drift_cfg = replace(drift_cfg, **updates)

        mapping_checks: tuple[Gate4MappingConfig, ...] = ()
        if policy is not None and policy.mapping_checks:
            mapping_checks = tuple(policy.mapping_checks)

        gate1 = Gate1SourcesGate(policy)
        gate2 = Gate2ContractsGate(policy)
        gate3 = Gate3RowDriftGate(drift_cfg)
        gate4 = Gate4MappingGate(mapping_checks)

        runner = GateRunner([gate1, gate2, gate3, gate4])

        get_gates = getattr(self.pack, "get_quality_gates", None)
        if callable(get_gates):
            runner.register_many(get_gates())
        else:
            legacy_reconcile = getattr(self.pack, "run_gate5_reconciliation", None)
            if callable(legacy_reconcile):
                runner.register(_LegacyReconcileGate(self.pack))

        runner.register_many(self._extra_gates)
        return runner, gate2

    def _expected_tables(self) -> list[str]:
        bitable_schema = getattr(self.pack, "bitable_schema", None)
        if bitable_schema is None:
            return []
        schema_data = json.loads(Path(bitable_schema.schema_path).read_text(encoding="utf-8"))
        return [
            tbl["table_slug"]
            for base in (schema_data.get("bases") or [])
            for tbl in (base.get("tables") or [])
        ]

    def _resolve_bindings(
        self,
        *,
        bindings_path: Path | str | None = None,
        app_token: str | None = None,
    ) -> tuple[FieldBindingRegistry | None, dict[str, str] | None]:
        bitable_schema = getattr(self.pack, "bitable_schema", None)
        effective_path = (
            bindings_path
            if bindings_path is not None
            else getattr(bitable_schema, "bindings_path", None)
        )
        if hasattr(self.pack, "get_binding_registry"):
            resolved = self.pack.get_binding_registry(
                bindings_path=effective_path,
                app_token=app_token,
            )
            if len(resolved) < 2:
                raise ValueError("get_binding_registry must return (registry, table_slug_to_id)")
            return resolved[0], resolved[1]
        if effective_path is not None:
            return FieldBindingRegistry.from_json_file(
                Path(effective_path),
                app_token_override=app_token,
            )
        return None, None

    @staticmethod
    def _collect_live_fields_by_table_id(
        fields_by_slug: dict[str, list[dict[str, Any]]],
        registry: FieldBindingRegistry,
        table_slug_to_id: dict[str, str] | None,
    ) -> dict[str, list[dict[str, Any]]]:
        slug_map = table_slug_to_id or registry.table_slug_to_id
        return {
            slug_map[slug]: fields
            for slug, fields in fields_by_slug.items()
            if slug in slug_map
        }

    def load_local_sources(self, source_dir: Path) -> dict[str, list[dict[str, Any]]]:
        tables: dict[str, list[dict[str, Any]]] = {}
        for json_file in sorted(source_dir.glob("*.json")):
            payload = json.loads(json_file.read_text(encoding="utf-8"))
            slug = payload.get("table_slug") or json_file.stem
            tables[str(slug)] = list(payload.get("records") or [])
        return tables

    def _inspect_active_version_readonly(
        self,
        *,
        lake_root: Path,
        storage: ObjectStorageAdapter | None,
        pointer_store: ControlPlanePointerStore | None,
    ) -> str | None:
        domain_id = self.pack.domain_id
        if pointer_store is not None:
            ptr = pointer_store.get_release_pointer(domain_id)
            return ptr.active_version if ptr is not None else None
        if storage is not None:
            pkey = f"{domain_id}/current-pointer.json"
            if storage.head_object(pkey) is not None:
                try:
                    raw = storage.get_object(pkey)
                    parsed = json.loads(raw.decode("utf-8"))
                    if isinstance(parsed, dict) and parsed.get("activeVersion"):
                        return str(parsed["activeVersion"])
                except (ObjectStorageError, OSError, UnicodeDecodeError, json.JSONDecodeError, ValueError) as exc:
                    _LOGGER.warning(
                        "Failed to inspect active version from storage key=%s: %s",
                        pkey,
                        type(exc).__name__,
                    )
                    return None
            return None
        pointer_file = lake_root / domain_id / "current-pointer.json"
        if pointer_file.is_file():
            ptr = FileControlPlanePointerStore(lake_root).get_release_pointer(domain_id)
            return ptr.active_version if ptr is not None else None
        return None

    def _load_historical_passed_audits_readonly(
        self,
        *,
        lake_root: Path,
        audit_store: BatchAuditStore | None,
        pointer_store: ControlPlanePointerStore | None,
    ) -> list[BatchAuditRecord]:
        domain_id = self.pack.domain_id
        if audit_store is not None:
            return audit_store.list_batch_audits(domain_id, status="PASSED", limit=100)
        if isinstance(pointer_store, BatchAuditStore):
            return pointer_store.list_batch_audits(domain_id, status="PASSED", limit=100)
        if lake_root.exists():
            return FileControlPlanePointerStore(lake_root).list_batch_audits(
                domain_id,
                status="PASSED",
                limit=100,
            )
        return []

    @staticmethod
    def _resolve_audit_store_for_write(
        *,
        lake_root: Path,
        dry_run: bool,
        persist_audit: bool | None,
        audit_store: BatchAuditStore | None,
        pointer_store: ControlPlanePointerStore | None,
    ) -> BatchAuditStore | None:
        if dry_run:
            return None
        if persist_audit is False:
            return None
        if persist_audit is None:
            active = (
                audit_store is not None
                or pointer_store is not None
                or lake_root.exists()
            )
            if not active:
                return None
        if audit_store is not None:
            return audit_store
        if isinstance(pointer_store, BatchAuditStore):
            return pointer_store
        return FileControlPlanePointerStore(lake_root)

    @staticmethod
    def _build_gate_alerts(
        *,
        domain_id: str,
        batch_id: str,
        data_version: str,
        source_mode: str,
        is_synthetic: bool,
        retained_version: str | None,
        outcomes: Sequence[GateOutcome],
    ) -> list[AlertEvent]:
        alerts: list[AlertEvent] = []
        for idx, outcome in enumerate(outcomes):
            if outcome.passed:
                continue
            is_blocking = outcome.severity == "blocking"
            severity = "critical" if is_blocking else "warning"
            suffix = "FAILED" if is_blocking else "WARNING"
            code = f"{outcome.gate_name.upper()}_{suffix}"
            title = (
                f"{domain_id} quality gate failed: {outcome.gate_name}"
                if is_blocking
                else f"{domain_id} quality gate warning: {outcome.gate_name}"
            )
            alerts.append(
                AlertEvent(
                    event_id=f"{batch_id}:{outcome.gate_name}:{idx}",
                    domain_id=domain_id,
                    batch_id=batch_id,
                    data_version=data_version,
                    severity=severity,
                    code=code,
                    title=title,
                    message=outcome.detail,
                    gate_name=outcome.gate_name,
                    retained_version=retained_version,
                    is_synthetic=is_synthetic,
                    source_mode=source_mode,
                    details={
                        "stage": outcome.stage,
                        "severity": outcome.severity,
                        "metrics": dict(outcome.metrics),
                        "issues": list(outcome.issues[:20]),
                    },
                )
            )
        return alerts

    @staticmethod
    def _build_gate_summary(
        *,
        data_version: str,
        source_mode: str,
        is_synthetic: bool,
        dry_run: bool,
        gates_passed: bool,
        blocked_stage: str | None,
        retained_version: str | None,
        fallback_to_retained: bool,
        pointer_action: str,
        gates: Sequence[GateOutcome],
        alerts: Sequence[AlertEvent],
        incremental_summary: IncrementalRunSummary | None = None,
    ) -> dict[str, Any]:
        by_severity: dict[str, int] = {}
        for event in alerts:
            by_severity[event.severity] = by_severity.get(event.severity, 0) + 1
        summary: dict[str, Any] = {
            "schemaVersion": 1,
            "dataVersion": data_version,
            "sourceMode": source_mode,
            "isSynthetic": bool(is_synthetic),
            "dryRun": bool(dry_run),
            "gatesPassed": bool(gates_passed),
            "blockedStage": blocked_stage,
            "retainedVersion": retained_version,
            "fallbackToRetained": bool(fallback_to_retained),
            "pointerAction": pointer_action,
            "gates": [
                {
                    "gateName": g.gate_name,
                    "stage": g.stage,
                    "severity": g.severity,
                    "passed": bool(g.passed),
                    "detail": g.detail,
                    "metrics": dict(g.metrics),
                    "issues": list(g.issues),
                }
                for g in gates
            ],
            "alertSummary": {
                "total": len(alerts),
                "bySeverity": by_severity,
                "events": [a.to_dict() for a in alerts],
            },
        }
        if incremental_summary is not None:
            summary["incrementalSummary"] = incremental_summary.to_dict()
        for g in gates:
            if g.gate_name == "gate3_row_drift":
                cutover_marker = g.metrics.get("cutover_marker")
                if isinstance(cutover_marker, str) and cutover_marker.strip():
                    summary["cutoverMarker"] = cutover_marker.strip()
                if g.metrics.get("reset_baseline") is True:
                    summary["gate3BaselineReset"] = True
                break
        return summary

    @staticmethod
    def _dispatch_alerts(
        notifier: AlertNotifier | None,
        alerts: Sequence[AlertEvent],
        *,
        dry_run: bool,
    ) -> None:
        if dry_run or notifier is None or not alerts:
            return
        for event in alerts:
            try:
                notifier.notify(event)
            except Exception as exc:
                _LOGGER.warning(
                    "Alert delivery error isolated for event=%s gate=%s: %s",
                    event.event_id,
                    event.gate_name,
                    type(exc).__name__,
                )

    def validate_source(
        self,
        *,
        source_mode: str = "local-synthetic",
        source_dir: Path | None = None,
        source_adapter: UpstreamTableSource | None = None,
        bindings_path: Path | None = None,
        app_token: str | None = None,
        is_synthetic: bool | None = None,
    ) -> dict[str, Any]:
        """Run read-only Gate 1/Gate 2 preflight validation with zero record downloads or writes."""
        if source_mode not in _VALID_SOURCE_MODES:
            raise ValueError(f"Unsupported source_mode: {source_mode!r}")

        expected_tables = self._expected_tables()
        registry, table_slug_to_id = self._resolve_bindings(
            bindings_path=bindings_path,
            app_token=app_token,
        )

        gates: list[GateOutcome] = []
        fields_by_slug: dict[str, list[dict[str, Any]]] = {}

        if source_mode == "feishu-bitable":
            if source_adapter is None:
                raise ValueError("source_adapter is required for feishu-bitable validate_source")
            if registry is None:
                raise ValueError("FieldBindingRegistry is required for feishu-bitable validate_source")
            effective_is_synthetic = (
                source_adapter.is_synthetic if is_synthetic is None else bool(is_synthetic)
            )
            require_live_type = True
            fields_by_slug = source_adapter.fetch_table_fields(expected_tables)
            missing = [t for t in expected_tables if t not in fields_by_slug]
            empty = [t for t in expected_tables if t in fields_by_slug and len(fields_by_slug[t]) == 0]
            gates.append(
                GateOutcome(
                    gate_name="gate1_sources",
                    passed=not missing and not empty,
                    detail=(
                        "all source table schemas ready"
                        if not missing and not empty
                        else f"missing={missing}, empty={empty}"
                    ),
                    metrics={"table_count": len(fields_by_slug)},
                )
            )
        else:
            require_live_type = False
            if source_adapter is not None:
                effective_is_synthetic = (
                    source_adapter.is_synthetic if is_synthetic is None else bool(is_synthetic)
                )
                fields_by_slug = source_adapter.fetch_table_fields(expected_tables)
                missing = [t for t in expected_tables if t not in fields_by_slug]
                empty = [t for t in expected_tables if t in fields_by_slug and len(fields_by_slug[t]) == 0]
                gates.append(
                    GateOutcome(
                        gate_name="gate1_sources",
                        passed=not missing and not empty,
                        detail=(
                            "all source table schemas ready"
                            if not missing and not empty
                            else f"missing={missing}, empty={empty}"
                        ),
                        metrics={"table_count": len(fields_by_slug)},
                    )
                )
            else:
                if source_dir is None:
                    raise ValueError(
                        "source_dir is required for local-synthetic validate_source when source_adapter is not provided"
                    )
                resolved_dir = Path(source_dir)
                if not resolved_dir.exists() or not resolved_dir.is_dir():
                    raise ValueError(f"source_dir does not exist: {resolved_dir}")
                effective_is_synthetic = True if is_synthetic is None else bool(is_synthetic)
                local_tables = self.load_local_sources(resolved_dir)
                policy = self._effective_policy()
                eff_optional = (
                    policy.optional_empty_tables
                    if policy is not None and policy.optional_empty_tables
                    else tuple(
                        tok.strip()
                        for tok in str(os.environ.get(ENV_GATE1_OPTIONAL_EMPTY_TABLES) or "").split(",")
                        if tok.strip()
                    )
                )
                eff_onboarding = (
                    bool(policy.allow_empty_in_onboarding)
                    if policy is not None and policy.allow_empty_in_onboarding
                    else str(os.environ.get(ENV_GATE1_ALLOW_EMPTY_IN_ONBOARDING) or "").strip().lower()
                    in ("1", "true", "yes", "on")
                )
                gates.append(
                    evaluate_gate1_sources(
                        local_tables,
                        expected_tables,
                        optional_empty_tables=eff_optional,
                        allow_empty_in_onboarding=eff_onboarding,
                    )
                )
                bitable_schema = getattr(self.pack, "bitable_schema", None)
                if registry is not None and table_slug_to_id and bitable_schema is not None:
                    adapter = LocalJsonSourceAdapter(
                        source_dir=resolved_dir,
                        registry=registry,
                        table_slug_to_id=table_slug_to_id,
                        schema_path=Path(bitable_schema.schema_path),
                        is_synthetic=effective_is_synthetic,
                    )
                    present_slugs = [
                        slug
                        for slug in expected_tables
                        if slug in table_slug_to_id and (resolved_dir / f"{slug}.json").is_file()
                    ]
                    if present_slugs:
                        fields_by_slug = adapter.fetch_table_fields(present_slugs)

        schema_validation: BindingValidationSummary | None = None
        if registry is not None:
            live_fields_by_table_id = self._collect_live_fields_by_table_id(
                fields_by_slug,
                registry,
                table_slug_to_id,
            )
            gate2_outcome, schema_validation = evaluate_gate2_field_bindings(
                registry,
                live_fields_by_table_id,
                require_live_type=require_live_type,
            )
            gates.append(gate2_outcome)

        ok = all(g.passed for g in gates) and (
            schema_validation.passed if schema_validation is not None else True
        )
        return {
            "ok": ok,
            "domain_id": self.pack.domain_id,
            "source_mode": source_mode,
            "is_synthetic": effective_is_synthetic,
            "gates": [asdict(g) for g in gates],
            "schema_validation": schema_validation.to_dict() if schema_validation is not None else None,
        }

    @staticmethod
    def _last_day_of_month(ym: str) -> str:
        year_s, month_s = ym.split("-")
        year = int(year_s)
        month = int(month_s)
        last_day = calendar.monthrange(year, month)[1]
        return f"{year:04d}-{month:02d}-{last_day:02d}"

    @staticmethod
    def _union_date_windows(w1: DateWindow | None, w2: DateWindow) -> DateWindow:
        if w1 is None:
            return w2
        return DateWindow(
            start_date=min(w1.start_date, w2.start_date),
            end_date=max(w1.end_date, w2.end_date),
            months=tuple(sorted(set(w1.months) | set(w2.months))),
        )

    @staticmethod
    def _merge_extract_stats(
        s1: TableExtractStats | None,
        s2: TableExtractStats,
        merged_window: DateWindow,
    ) -> TableExtractStats:
        if s1 is None:
            return replace(s2, window=merged_window)
        max_cursor = s1.max_observed_cursor
        if s2.max_observed_cursor is not None:
            max_cursor = (
                s2.max_observed_cursor
                if max_cursor is None
                else max(max_cursor, s2.max_observed_cursor)
            )
        return TableExtractStats(
            table_slug=s1.table_slug,
            strategy=s1.strategy,
            window=merged_window,
            pages_fetched=s1.pages_fetched + s2.pages_fetched,
            records_fetched=s1.records_fetched + s2.records_fetched,
            bisected_windows=s1.bisected_windows + s2.bisected_windows,
            empty_cursor_records=s1.empty_cursor_records + s2.empty_cursor_records,
            max_observed_cursor=max_cursor,
            used_fallback_full=s1.used_fallback_full or s2.used_fallback_full,
        )

    @staticmethod
    def _read_release_manifest_readonly(
        storage: ObjectStorageAdapter | None,
        domain_id: str,
        data_version: str | None,
    ) -> dict[str, Any] | None:
        if storage is None or not data_version:
            return None
        mkey = f"{domain_id}/lake/v={data_version}/release-manifest.json"
        try:
            if storage.head_object(mkey) is None:
                return None
            parsed = json.loads(storage.get_object(mkey).decode("utf-8"))
            return dict(parsed) if isinstance(parsed, Mapping) else None
        except (ObjectStorageError, UnicodeDecodeError, json.JSONDecodeError, ValueError):
            return None

    def _resolve_incremental_specs(
        self,
        expected_tables: Sequence[str],
    ) -> tuple[TableSyncSpec, ...] | None:
        get_specs = getattr(self.pack, "get_incremental_table_specs", None)
        if not callable(get_specs):
            return None
        raw_specs = list(get_specs())
        if not raw_specs:
            raise ValueError("get_incremental_table_specs() must return at least one TableSyncSpec")
        by_slug = {spec.table_slug: spec for spec in raw_specs}
        ordered: list[TableSyncSpec] = list(raw_specs)
        for slug in expected_tables:
            if slug not in by_slug:
                ordered.append(TableSyncSpec(table_slug=slug, strategy="FULL"))
        return tuple(ordered)

    @staticmethod
    def _build_incremental_summary(
        *,
        sync_plan: ResolvedSyncPlan,
        delta_row_counts: Mapping[str, int],
        merged_row_counts: Mapping[str, int],
        dirty_months: tuple[str, ...],
        carried_forward_partitions: int,
        rebuilt_partitions: int,
        checkpoint: IncrementalCheckpoint | None,
        checkpoint_updated: bool,
        extract_stats_by_table: Mapping[str, TableExtractStats],
    ) -> IncrementalRunSummary:
        windows: dict[str, dict[str, Any]] = {}
        watermarks: dict[str, str | None] = {}
        for slug in sorted(sync_plan.specs_by_slug.keys()):
            st = extract_stats_by_table.get(slug)
            win = st.window if (st is not None and st.window is not None) else sync_plan.windows_by_slug.get(slug)
            if win is not None:
                windows[slug] = {
                    "start_date": win.start_date,
                    "end_date": win.end_date,
                    "months": list(win.months),
                }
            else:
                windows[slug] = {
                    "start_date": None,
                    "end_date": None,
                    "months": [],
                }
            wm = checkpoint.tables.get(slug) if checkpoint is not None else None
            watermarks[slug] = wm.watermark_date if wm is not None else None

        return IncrementalRunSummary(
            requested_sync_mode=sync_plan.requested_sync_mode,
            effective_sync_mode=sync_plan.effective_sync_mode,
            scope=sync_plan.scope,
            windows=windows,
            delta_row_counts={
                slug: int(delta_row_counts.get(slug, 0))
                for slug in sorted(sync_plan.specs_by_slug.keys())
            },
            merged_row_counts={
                slug: int(merged_row_counts.get(slug, 0))
                for slug in sorted(sync_plan.specs_by_slug.keys())
            },
            dirty_months=dirty_months,
            carried_forward_partitions=carried_forward_partitions,
            rebuilt_partitions=rebuilt_partitions,
            watermarks=watermarks,
            checkpoint_updated=checkpoint_updated,
            extract_stats={
                slug: st.to_dict()
                for slug, st in sorted(extract_stats_by_table.items())
            },
        )

    def _load_org_directory_snapshot(
        self,
        *,
        lake_root: Path,
        org_directory: dict[str, Any] | None,
        org_snapshot_path: Path | None,
    ) -> dict[str, Any] | None:
        if org_directory is not None:
            return org_directory
        candidate = (
            Path(org_snapshot_path)
            if org_snapshot_path is not None
            else (lake_root / "_platform" / "org-directory.json")
        )
        if not candidate.is_file():
            if org_snapshot_path is None:
                cp_state = lake_root / "_platform" / "control-plane-state.json"
                if cp_state.is_file():
                    try:
                        cp_data = json.loads(cp_state.read_text(encoding="utf-8"))
                    except (OSError, UnicodeDecodeError, json.JSONDecodeError) as exc:
                        raise ValueError(
                            f"Failed to load org directory from control-plane state {cp_state}: {exc}"
                        ) from exc
                    if (
                        isinstance(cp_data, dict)
                        and isinstance(cp_data.get("departments"), list)
                        and isinstance(cp_data.get("users"), list)
                        and (len(cp_data["departments"]) > 0 or len(cp_data["users"]) > 0)
                    ):
                        cursors = cp_data.get("orgCursors")
                        first_cursor = (
                            cursors[0]
                            if isinstance(cursors, list) and len(cursors) > 0 and isinstance(cursors[0], dict)
                            else None
                        )
                        provider_id = (
                            str(cp_data.get("latestCursorProviderId") or "").strip()
                            or (str(first_cursor.get("providerId") or "").strip() if first_cursor else "")
                            or "control-plane"
                        )
                        return {
                            "schemaVersion": 1,
                            "providerId": provider_id,
                            "generatedAt": (
                                str(first_cursor.get("updatedAt") or "")
                                if first_cursor and first_cursor.get("updatedAt")
                                else dt.datetime.now(TZ_UTC8).isoformat()
                            ),
                            "cursor": first_cursor,
                            "departments": cp_data["departments"],
                            "users": cp_data["users"],
                            "dedupEventIds": (
                                cp_data.get("processedOrgEventIds")
                                if isinstance(cp_data.get("processedOrgEventIds"), list)
                                else []
                            ),
                        }
            return None
        try:
            raw = candidate.read_text(encoding="utf-8")
            data = json.loads(raw)
        except (OSError, UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise ValueError(f"Failed to load org directory snapshot {candidate}: {exc}") from exc
        if (
            not isinstance(data, dict)
            or type(data.get("schemaVersion")) is not int
            or data.get("schemaVersion") != 1
            or not isinstance(data.get("departments"), list)
            or not isinstance(data.get("users"), list)
        ):
            raise ValueError(f"Invalid org directory snapshot format in {candidate}")
        return data

    def run_local(
        self,
        *,
        source_dir: Path | None = None,
        lake_root: Path,
        data_version: str | None = None,
        report_date: str | None = None,
        dry_run: bool = False,
        source_mode: str = "local-synthetic",
        source_adapter: UpstreamTableSource | None = None,
        bindings_path: Path | None = None,
        app_token: str | None = None,
        is_synthetic: bool | None = None,
        storage: ObjectStorageAdapter | None = None,
        pointer_store: ControlPlanePointerStore | None = None,
        artifact_formats: Sequence[str] = ("parquet", "json"),
        parquet_compression: Literal["uncompressed", "gzip"] = DEFAULT_PARQUET_COMPRESSION,
        omit_deprecated_legacy_artifacts: bool = False,
        promote: bool = True,
        batch_id: str | None = None,
        audit_store: BatchAuditStore | None = None,
        alert_notifier: AlertNotifier | None = None,
        reference_time: dt.datetime | None = None,
        persist_audit: bool | None = None,
        sync_mode: SyncMode = "auto",
        window_start: str | None = None,
        window_end: str | None = None,
        overlap_days: int | None = None,
        max_window_days: int | None = None,
        max_records_per_window: int | None = None,
        include_monthly_partitions: bool | None = None,
        org_directory: dict[str, Any] | None = None,
        org_snapshot_path: Path | None = None,
    ) -> PipelineRunReport:
        if source_mode not in _VALID_SOURCE_MODES:
            raise ValueError(f"Unsupported source_mode: {source_mode!r}")
        if omit_deprecated_legacy_artifacts and not bool(
            getattr(self.pack, "supports_omit_deprecated_legacy_artifacts", False)
        ):
            raise ValueError(
                f"omit_deprecated_legacy_artifacts=True refused for domain {self.pack.domain_id!r}: "
                "domain pack has not declared supports_omit_deprecated_legacy_artifacts=True "
                "(complete frontend/MCP canonical cutover before enabling artifact omission)"
            )

        if report_date is None:
            ref_dt = (
                reference_time.astimezone(TZ_UTC8)
                if reference_time is not None
                else dt.datetime.now(TZ_UTC8)
            )
            effective_report_date = ref_dt.date().isoformat()
        else:
            raw_report_date = str(report_date).strip()
            if not raw_report_date:
                raise ValueError("report_date must be a non-empty YYYY-MM-DD string")
            try:
                effective_report_date = dt.date.fromisoformat(raw_report_date).isoformat()
            except ValueError as exc:
                raise ValueError(
                    f"Invalid report_date {report_date!r}; expected YYYY-MM-DD"
                ) from exc
            if effective_report_date != raw_report_date:
                raise ValueError(
                    f"Invalid report_date {report_date!r}; expected canonical YYYY-MM-DD"
                )

        sync_options = IncrementalSyncOptions(
            sync_mode=sync_mode,
            window_start=window_start,
            window_end=window_end,
            overlap_days=overlap_days,
            max_window_days=max_window_days,
            max_records_per_window=max_records_per_window,
        )

        started_at = dt.datetime.now(TZ_UTC8).isoformat()
        version = data_version or dt.datetime.now(TZ_UTC8).strftime("%Y%m%d-%H%M%S")
        effective_batch_id = (batch_id or "").strip() or f"batch-{version}-{uuid.uuid4().hex[:8]}"
        effective_notifier = alert_notifier if alert_notifier is not None else self._alert_notifier
        expected_tables = self._expected_tables()
        registry, table_slug_to_id = self._resolve_bindings(
            bindings_path=bindings_path,
            app_token=app_token,
        )

        existing_active_version = self._inspect_active_version_readonly(
            lake_root=lake_root,
            storage=storage,
            pointer_store=pointer_store,
        )
        historical_audits = self._load_historical_passed_audits_readonly(
            lake_root=lake_root,
            audit_store=audit_store,
            pointer_store=pointer_store,
        )

        active_adapter: UpstreamTableSource | None = None
        if source_mode == "feishu-bitable":
            if source_adapter is None:
                raise ValueError("source_adapter is required for feishu-bitable mode")
            if registry is None:
                raise ValueError("FieldBindingRegistry is required for feishu-bitable mode")
            active_adapter = source_adapter
            effective_is_synthetic = (
                source_adapter.is_synthetic if is_synthetic is None else bool(is_synthetic)
            )
            require_live_type = True
        else:
            effective_is_synthetic = True if is_synthetic is None else bool(is_synthetic)
            require_live_type = False
            if source_adapter is not None:
                active_adapter = source_adapter
            else:
                if source_dir is None:
                    raise ValueError(
                        "source_dir is required for local-synthetic mode when source_adapter is not provided"
                    )
                bitable_schema = getattr(self.pack, "bitable_schema", None)
                if registry is not None and table_slug_to_id and bitable_schema is not None:
                    active_adapter = LocalJsonSourceAdapter(
                        source_dir=source_dir,
                        registry=registry,
                        table_slug_to_id=table_slug_to_id,
                        schema_path=Path(bitable_schema.schema_path),
                        is_synthetic=effective_is_synthetic,
                    )

        read_storage: ObjectStorageAdapter | None = (
            storage
            if storage is not None
            else (LocalFilesystemObjectStorageAdapter(lake_root) if lake_root.exists() else None)
        )
        read_state_store = IncrementalStateStore(read_storage) if read_storage is not None else None
        incremental_specs = self._resolve_incremental_specs(expected_tables)
        effective_include_partitions = (
            (incremental_specs is not None)
            if include_monthly_partitions is None
            else bool(include_monthly_partitions)
        )

        prior_checkpoint: IncrementalCheckpoint | None = None
        sync_plan: ResolvedSyncPlan | None = None
        if incremental_specs is not None:
            if read_state_store is not None:
                prior_checkpoint = read_state_store.load_checkpoint(
                    self.pack.domain_id,
                    is_synthetic=effective_is_synthetic,
                )
                if (
                    prior_checkpoint is not None
                    and existing_active_version is not None
                    and prior_checkpoint.last_successful_version
                    and prior_checkpoint.last_successful_version != existing_active_version
                ):
                    active_manifest = self._read_release_manifest_readonly(
                        read_storage,
                        self.pack.domain_id,
                        existing_active_version,
                    )
                    if (
                        active_manifest is not None
                        and bool(active_manifest.get("isSynthetic", True))
                        == bool(effective_is_synthetic)
                    ):
                        aligned_cp = read_state_store.load_version_checkpoint(
                            self.pack.domain_id,
                            existing_active_version,
                            is_synthetic=effective_is_synthetic,
                        )
                        prior_checkpoint = aligned_cp
            sync_plan = resolve_sync_plan(
                incremental_specs,
                checkpoint=prior_checkpoint,
                sync_options=sync_options,
                source_mode=source_mode,
                report_date=effective_report_date,
                is_synthetic=effective_is_synthetic,
            )

        is_delta_merge = (
            sync_plan is not None
            and sync_plan.effective_sync_mode in ("incremental", "backfill_window")
        )

        snapshots: dict[str, TableSnapshot] | None = None
        extract_stats_by_table: dict[str, TableExtractStats] = {}
        declared_aux_slugs = frozenset(
            str(s).strip()
            for s in (getattr(self.pack, "optional_aux_table_slugs", None) or ())
            if isinstance(s, str) and s.strip()
        )
        aux_local_sources: dict[str, list[dict[str, Any]]] = {}
        if active_adapter is not None:
            extract_incremental = getattr(active_adapter, "extract_tables_incremental", None)
            if sync_plan is not None and callable(extract_incremental):
                extract_res = extract_incremental(
                    expected_tables,
                    sync_specs=sync_plan.specs_by_slug,
                    windows=sync_plan.windows_by_slug,
                )
                snapshots = extract_res.snapshots
                extract_stats_by_table = dict(extract_res.stats_by_table)
            else:
                snapshots = active_adapter.extract_tables(expected_tables)
                for slug, snap in snapshots.items():
                    if snap.extract_stats is not None:
                        extract_stats_by_table[slug] = snap.extract_stats
            raw_sources = {slug: list(snap.records) for slug, snap in snapshots.items()}
            if (
                declared_aux_slugs
                and source_mode == "local-synthetic"
                and source_dir is not None
                and source_adapter is None
            ):
                expected_set = set(expected_tables)
                for extra_slug, extra_rows in self.load_local_sources(Path(source_dir)).items():
                    if extra_slug in declared_aux_slugs and extra_slug not in expected_set and extra_slug not in raw_sources:
                        aux_local_sources[extra_slug] = extra_rows
        else:
            assert source_dir is not None
            raw_sources = self.load_local_sources(source_dir)
            if declared_aux_slugs:
                expected_set = set(expected_tables)
                for extra_slug, extra_rows in raw_sources.items():
                    if extra_slug in declared_aux_slugs and extra_slug not in expected_set:
                        aux_local_sources[extra_slug] = extra_rows

        delta_row_counts: dict[str, int] = {
            slug: len(rows) for slug, rows in raw_sources.items()
        }
        table_plans: dict[str, TableMergePlan] = {}
        union_dirty_months: tuple[str, ...] = ()
        already_projected = False
        sources = raw_sources

        if is_delta_merge:
            assert sync_plan is not None
            pre_binding_summary: BindingValidationSummary | None = None
            binding_passed = True
            if registry is not None and snapshots is not None:
                fields_by_slug = {slug: snap.fields for slug, snap in snapshots.items()}
                live_fields_by_table_id = self._collect_live_fields_by_table_id(
                    fields_by_slug,
                    registry,
                    table_slug_to_id,
                )
                _, pre_binding_summary = evaluate_gate2_field_bindings(
                    registry,
                    live_fields_by_table_id,
                    require_live_type=require_live_type,
                )
                binding_passed = pre_binding_summary.passed

            if binding_passed:
                if registry is not None and pre_binding_summary is not None and snapshots is not None:
                    projected_delta: dict[str, list[dict[str, Any]]] = {}
                    for slug, snap in snapshots.items():
                        projected_delta[slug] = registry.project_records(
                            snap.table_id,
                            snap.records,
                            pre_binding_summary.table_reports[snap.table_id],
                        )
                    already_projected = True
                else:
                    projected_delta = raw_sources

                baselines_by_slug: dict[str, tuple[dict[str, list[dict[str, Any]]], dict[str, str]]] = {}
                for slug in expected_tables:
                    spec = sync_plan.specs_by_slug[slug]
                    window = sync_plan.windows_by_slug.get(slug)
                    if (
                        prior_checkpoint is not None
                        and slug in prior_checkpoint.tables
                        and read_state_store is not None
                    ):
                        prior_wm = prior_checkpoint.tables[slug]
                        active_months = [
                            m for m, cnt in prior_wm.partition_row_counts.items() if cnt > 0
                        ]
                        base_parts = read_state_store.load_all_source_partitions(
                            self.pack.domain_id,
                            slug,
                            active_months,
                            is_synthetic=effective_is_synthetic,
                            expected_row_counts=prior_wm.partition_row_counts,
                            partition_object_keys=prior_wm.partition_object_keys or None,
                        )
                        base_idx = read_state_store.load_key_index(
                            self.pack.domain_id,
                            slug,
                            is_synthetic=effective_is_synthetic,
                            key_override=prior_wm.key_index_object_key,
                        )
                    else:
                        base_parts = {}
                        base_idx = {}
                    baselines_by_slug[slug] = (base_parts, base_idx)
                    table_plans[slug] = merge_table_partitions(
                        table_slug=slug,
                        spec=spec,
                        baseline_by_month=base_parts,
                        baseline_key_index=base_idx,
                        incoming_records=projected_delta.get(slug, []),
                        effective_mode=sync_plan.effective_sync_mode,
                        window=window,
                    )

                inc_dirty_months: set[str] = set()
                for slug, plan in table_plans.items():
                    if sync_plan.specs_by_slug[slug].strategy == "INCREMENTAL_DATE_WINDOW":
                        for month in plan.dirty_months:
                            if month != NULL_PARTITION_MONTH:
                                inc_dirty_months.add(month)

                followup_extract = (
                    getattr(active_adapter, "extract_tables_incremental", None)
                    if active_adapter is not None
                    else None
                )
                if inc_dirty_months and callable(followup_extract):
                    for slug, spec in sync_plan.specs_by_slug.items():
                        if spec.strategy != "MONTHLY_FULL_REFRESH":
                            continue
                        fetched_win = sync_plan.windows_by_slug.get(slug)
                        fetched_months = set(fetched_win.months) if fetched_win is not None else set()
                        missing_dirty = sorted(inc_dirty_months - fetched_months)
                        if not missing_dirty:
                            continue
                        extra_window = DateWindow(
                            start_date=f"{missing_dirty[0]}-01",
                            end_date=self._last_day_of_month(missing_dirty[-1]),
                            months=tuple(missing_dirty),
                        )
                        followup_spec = (
                            replace(spec, include_empty_cursor=False)
                            if spec.include_empty_cursor
                            else spec
                        )
                        extra_res = followup_extract(
                            [slug],
                            sync_specs={slug: followup_spec},
                            windows={slug: extra_window},
                        )
                        extra_snap = extra_res.snapshots[slug]
                        if (
                            registry is not None
                            and pre_binding_summary is not None
                        ):
                            extra_records = registry.project_records(
                                extra_snap.table_id,
                                extra_snap.records,
                                pre_binding_summary.table_reports[extra_snap.table_id],
                            )
                        else:
                            extra_records = list(extra_snap.records)

                        merged_window = self._union_date_windows(fetched_win, extra_window)
                        sync_plan.windows_by_slug[slug] = merged_window
                        extra_stats = extra_res.stats_by_table.get(slug)
                        if extra_stats is not None:
                            extract_stats_by_table[slug] = self._merge_extract_stats(
                                extract_stats_by_table.get(slug),
                                extra_stats,
                                merged_window,
                            )

                        combined_incoming = list(projected_delta.get(slug, [])) + extra_records
                        delta_row_counts[slug] = len(combined_incoming)
                        base_parts, base_idx = baselines_by_slug[slug]
                        table_plans[slug] = merge_table_partitions(
                            table_slug=slug,
                            spec=spec,
                            baseline_by_month=base_parts,
                            baseline_key_index=base_idx,
                            incoming_records=combined_incoming,
                            effective_mode=sync_plan.effective_sync_mode,
                            window=merged_window,
                        )

                sources = {slug: plan.merged_records for slug, plan in table_plans.items()}
                dirty_set: set[str] = set()
                for plan in table_plans.values():
                    dirty_set.update(plan.dirty_months)
                union_dirty_months = tuple(
                    sorted(dirty_set, key=lambda m: (m == NULL_PARTITION_MONTH, m))
                )

        current_row_counts: dict[str, int] = {
            f"source.{slug}": len(rows)
            for slug, rows in sorted(sources.items())
        }
        current_row_counts["source_total"] = sum(len(rows) for rows in sources.values())

        resolved_org_directory = self._load_org_directory_snapshot(
            lake_root=lake_root,
            org_directory=org_directory,
            org_snapshot_path=org_snapshot_path,
        )

        lake_ctx = LakeContext(
            domain_id=self.pack.domain_id,
            data_version=version,
            source_dir=source_dir,
            source_tables=sources,
            is_synthetic=effective_is_synthetic,
            source_mode=source_mode,
            org_directory=resolved_org_directory,
        )
        gate_ctx = GateEvaluationContext(
            lake_ctx=lake_ctx,
            expected_tables=expected_tables,
            current_row_counts=current_row_counts,
            historical_audits=historical_audits,
            snapshots=snapshots,
            registry=registry,
            table_slug_to_id=table_slug_to_id,
            require_live_type=require_live_type,
            reference_time=reference_time,
            batch_id=effective_batch_id,
        )

        gate_runner, gate2_gate = self._build_gate_runner()
        pre_gates = gate_runner.run_stage("pre_transform", gate_ctx)
        schema_validation = gate2_gate.last_schema_validation
        lake_ctx.schema_validation = schema_validation

        write_audit_store = self._resolve_audit_store_for_write(
            lake_root=lake_root,
            dry_run=dry_run,
            persist_audit=persist_audit,
            audit_store=audit_store,
            pointer_store=pointer_store,
        )

        if gate_runner.has_blocking_failure(pre_gates):
            failed_inc_summary: IncrementalRunSummary | None = None
            if sync_plan is not None:
                failed_inc_summary = self._build_incremental_summary(
                    sync_plan=sync_plan,
                    delta_row_counts=delta_row_counts,
                    merged_row_counts={slug: len(rows) for slug, rows in sources.items()},
                    dirty_months=union_dirty_months,
                    carried_forward_partitions=0,
                    rebuilt_partitions=0,
                    checkpoint=prior_checkpoint,
                    checkpoint_updated=False,
                    extract_stats_by_table=extract_stats_by_table,
                )
            alerts = self._build_gate_alerts(
                domain_id=self.pack.domain_id,
                batch_id=effective_batch_id,
                data_version=version,
                source_mode=source_mode,
                is_synthetic=effective_is_synthetic,
                retained_version=existing_active_version,
                outcomes=pre_gates,
            )
            fallback_to_retained = existing_active_version is not None
            pointer_action = "DRY_RUN" if dry_run else ("RETAINED" if fallback_to_retained else "NONE")
            completed_at = dt.datetime.now(TZ_UTC8).isoformat()
            audit_rec: BatchAuditRecord | None = None
            if write_audit_store is not None:
                gate_summary = self._build_gate_summary(
                    data_version=version,
                    source_mode=source_mode,
                    is_synthetic=effective_is_synthetic,
                    dry_run=dry_run,
                    gates_passed=False,
                    blocked_stage="pre_transform",
                    retained_version=existing_active_version,
                    fallback_to_retained=fallback_to_retained,
                    pointer_action=pointer_action,
                    gates=pre_gates,
                    alerts=alerts,
                    incremental_summary=failed_inc_summary,
                )
                audit_rec = BatchAuditRecord(
                    batch_id=effective_batch_id,
                    domain_id=self.pack.domain_id,
                    status="FAILED",
                    gate_summary=gate_summary,
                    row_counts=dict(current_row_counts),
                    started_at=started_at,
                    completed_at=completed_at,
                )
                write_audit_store.upsert_batch_audit(audit_rec)

            self._dispatch_alerts(effective_notifier, alerts, dry_run=dry_run)
            return PipelineRunReport(
                domain_id=self.pack.domain_id,
                data_version=version,
                dry_run=dry_run,
                gates=pre_gates,
                gates_passed=False,
                active_rows=0,
                excluded_rows=0,
                artifact_count=0,
                report_count=0,
                pointer=None,
                source_mode=source_mode,
                is_synthetic=effective_is_synthetic,
                schema_validation=schema_validation,
                batch_id=effective_batch_id,
                retained_version=existing_active_version,
                fallback_to_retained=fallback_to_retained,
                blocked_stage="pre_transform",
                alerts=alerts,
                audit_record=audit_rec,
                reports=[],
                incremental_summary=failed_inc_summary,
            )

        if (
            not already_projected
            and registry is not None
            and schema_validation is not None
            and snapshots is not None
        ):
            projected_sources: dict[str, list[dict[str, Any]]] = {}
            for slug, snap in snapshots.items():
                projected_sources[slug] = registry.project_records(
                    snap.table_id,
                    snap.records,
                    schema_validation.table_reports[snap.table_id],
                )
            sources = projected_sources
            lake_ctx.source_tables = sources

        if sync_plan is not None and not is_delta_merge:
            for slug in expected_tables:
                spec = sync_plan.specs_by_slug[slug]
                base_idx = (
                    read_state_store.load_key_index(
                        self.pack.domain_id,
                        slug,
                        is_synthetic=effective_is_synthetic,
                    )
                    if (
                        prior_checkpoint is not None
                        and slug in prior_checkpoint.tables
                        and read_state_store is not None
                    )
                    else {}
                )
                table_plans[slug] = merge_table_partitions(
                    table_slug=slug,
                    spec=spec,
                    baseline_by_month={},
                    baseline_key_index=base_idx,
                    incoming_records=sources.get(slug, []),
                    effective_mode=sync_plan.effective_sync_mode,
                    window=sync_plan.windows_by_slug.get(slug),
                )
            sources = {slug: plan.merged_records for slug, plan in table_plans.items()}
            lake_ctx.source_tables = sources
            dirty_set = set()
            for plan in table_plans.values():
                dirty_set.update(plan.dirty_months)
            union_dirty_months = tuple(
                sorted(dirty_set, key=lambda m: (m == NULL_PARTITION_MONTH, m))
            )

        if aux_local_sources:
            merged_with_aux = dict(lake_ctx.source_tables)
            for aux_slug, aux_rows in aux_local_sources.items():
                merged_with_aux.setdefault(aux_slug, aux_rows)
            sources = merged_with_aux
            lake_ctx.source_tables = sources

        dwd_res = self.pack.transform_dwd(lake_ctx)
        lake_ctx.dwd_result = dwd_res
        ads_res = self.pack.build_ads(lake_ctx)
        lake_ctx.ads_result = ads_res

        build_taxonomy = getattr(self.pack, "build_dataset_taxonomy", None)
        if callable(build_taxonomy):
            dataset_taxonomy = build_taxonomy(lake_ctx)
        else:
            dataset_taxonomy = ads_res.taxonomy

        current_row_counts["dwd.active_rows"] = len(dwd_res.active_rows)
        current_row_counts["dwd.excluded_rows"] = len(dwd_res.excluded_rows)
        for art_name, art_rows in ads_res.artifacts.items():
            current_row_counts[f"ads.{art_name}"] = len(art_rows)

        post_gates = gate_runner.run_stage("post_transform", gate_ctx)
        gates = [*pre_gates, *post_gates]
        build_targeted = getattr(self.pack, "build_targeted_reports", None)
        if callable(build_targeted):
            reports = list(build_targeted(lake_ctx, effective_report_date))
        else:
            reports = list(self.pack.render_daily_reports(lake_ctx, effective_report_date))

        gates_passed = not gate_runner.has_blocking_failure(gates)
        alerts = self._build_gate_alerts(
            domain_id=self.pack.domain_id,
            batch_id=effective_batch_id,
            data_version=version,
            source_mode=source_mode,
            is_synthetic=effective_is_synthetic,
            retained_version=existing_active_version if not gates_passed else None,
            outcomes=gates,
        )

        pointer: dict[str, Any] | None = None
        all_artifacts = dict(ads_res.artifacts)
        all_artifacts["dwd/active_rows"] = dwd_res.active_rows

        if not gates_passed:
            post_failed_inc_summary: IncrementalRunSummary | None = None
            if sync_plan is not None:
                post_failed_inc_summary = self._build_incremental_summary(
                    sync_plan=sync_plan,
                    delta_row_counts=delta_row_counts,
                    merged_row_counts={slug: len(rows) for slug, rows in sources.items()},
                    dirty_months=union_dirty_months,
                    carried_forward_partitions=0,
                    rebuilt_partitions=0,
                    checkpoint=prior_checkpoint,
                    checkpoint_updated=False,
                    extract_stats_by_table=extract_stats_by_table,
                )
            fallback_to_retained = existing_active_version is not None
            pointer_action = "DRY_RUN" if dry_run else ("RETAINED" if fallback_to_retained else "NONE")
            completed_at = dt.datetime.now(TZ_UTC8).isoformat()
            audit_rec = None
            if write_audit_store is not None:
                gate_summary = self._build_gate_summary(
                    data_version=version,
                    source_mode=source_mode,
                    is_synthetic=effective_is_synthetic,
                    dry_run=dry_run,
                    gates_passed=False,
                    blocked_stage="post_transform",
                    retained_version=existing_active_version,
                    fallback_to_retained=fallback_to_retained,
                    pointer_action=pointer_action,
                    gates=gates,
                    alerts=alerts,
                    incremental_summary=post_failed_inc_summary,
                )
                audit_rec = BatchAuditRecord(
                    batch_id=effective_batch_id,
                    domain_id=self.pack.domain_id,
                    status="FAILED",
                    gate_summary=gate_summary,
                    row_counts=dict(current_row_counts),
                    started_at=started_at,
                    completed_at=completed_at,
                )
                write_audit_store.upsert_batch_audit(audit_rec)

            self._dispatch_alerts(effective_notifier, alerts, dry_run=dry_run)
            return PipelineRunReport(
                domain_id=self.pack.domain_id,
                data_version=version,
                dry_run=dry_run,
                gates=gates,
                gates_passed=False,
                active_rows=len(dwd_res.active_rows),
                excluded_rows=len(dwd_res.excluded_rows),
                artifact_count=len(all_artifacts),
                report_count=len(reports),
                pointer=None,
                source_mode=source_mode,
                is_synthetic=effective_is_synthetic,
                schema_validation=schema_validation,
                batch_id=effective_batch_id,
                retained_version=existing_active_version,
                fallback_to_retained=fallback_to_retained,
                blocked_stage="post_transform",
                alerts=alerts,
                audit_record=audit_rec,
                reports=reports,
                incremental_summary=post_failed_inc_summary,
            )

        effective_storage = storage or LocalFilesystemObjectStorageAdapter(lake_root)
        effective_pointer_store = (
            pointer_store
            if pointer_store is not None
            else (FileControlPlanePointerStore(lake_root) if storage is None else None)
        )
        publisher = LakePublisher(effective_storage, effective_pointer_store)
        artifact_schemas = self._resolve_artifact_schemas()

        prev_version_for_publish: str | None = None
        prev_manifest_for_publish: dict[str, Any] | None = None
        dirty_months_for_publish: tuple[str, ...] | None = None
        if effective_include_partitions and is_delta_merge:
            dirty_months_for_publish = union_dirty_months
            candidate_versions: list[str] = []
            if (
                prior_checkpoint is not None
                and prior_checkpoint.last_successful_version
            ):
                candidate_versions.append(prior_checkpoint.last_successful_version)
            if (
                existing_active_version is not None
                and existing_active_version not in candidate_versions
            ):
                candidate_versions.append(existing_active_version)
            for candidate_ver in candidate_versions:
                candidate_manifest = self._read_release_manifest_readonly(
                    effective_storage,
                    self.pack.domain_id,
                    candidate_ver,
                )
                if (
                    candidate_manifest is not None
                    and bool(candidate_manifest.get("isSynthetic", True))
                    == bool(effective_is_synthetic)
                ):
                    prev_version_for_publish = candidate_ver
                    prev_manifest_for_publish = candidate_manifest
                    break

        artifact_metadata_fn = getattr(self.pack, "build_artifact_metadata", None)
        artifact_metadata: Mapping[str, Mapping[str, Any]] | None = (
            artifact_metadata_fn(lake_ctx) if callable(artifact_metadata_fn) else None
        )

        try:
            pub_report = publisher.publish_rows(
                self.pack.domain_id,
                version,
                all_artifacts,
                is_synthetic=effective_is_synthetic,
                source_mode=source_mode,
                formats=artifact_formats,
                compression=parquet_compression,
                dry_run=dry_run,
                promote=promote,
                batch_id=effective_batch_id,
                dataset_taxonomy=dataset_taxonomy,
                artifact_schemas=artifact_schemas,
                artifact_metadata=artifact_metadata,
                omit_deprecated_legacy_artifacts=omit_deprecated_legacy_artifacts,
                include_monthly_partitions=effective_include_partitions,
                dirty_months=dirty_months_for_publish,
                previous_version=prev_version_for_publish,
                previous_manifest=prev_manifest_for_publish,
            )
            pointer = pub_report.pointer
        except Exception as exc:
            if not dry_run:
                pub_failed_inc_summary: IncrementalRunSummary | None = None
                if sync_plan is not None:
                    pub_failed_inc_summary = self._build_incremental_summary(
                        sync_plan=sync_plan,
                        delta_row_counts=delta_row_counts,
                        merged_row_counts={slug: len(rows) for slug, rows in sources.items()},
                        dirty_months=union_dirty_months,
                        carried_forward_partitions=0,
                        rebuilt_partitions=0,
                        checkpoint=prior_checkpoint,
                        checkpoint_updated=False,
                        extract_stats_by_table=extract_stats_by_table,
                    )
                storage_cfg = getattr(effective_storage, "_config", None)
                storage_secrets: tuple[str | None, ...] = (
                    getattr(storage_cfg, "secret_access_key", None),
                    getattr(storage_cfg, "session_token", None),
                ) if storage_cfg is not None else ()
                sanitized_msg = sanitize_sensitive_text(str(exc), extra_secrets=storage_secrets)
                pub_alert = AlertEvent(
                    event_id=f"{effective_batch_id}:publish:{len(alerts)}",
                    domain_id=self.pack.domain_id,
                    batch_id=effective_batch_id,
                    data_version=version,
                    severity="critical",
                    code="PUBLISH_FAILED",
                    title=f"{self.pack.domain_id} lake publish failed",
                    message=sanitized_msg,
                    gate_name="publish",
                    retained_version=existing_active_version,
                    is_synthetic=effective_is_synthetic,
                    source_mode=source_mode,
                    details={"stage": "publish", "error_type": type(exc).__name__},
                )
                fail_alerts = [*alerts, pub_alert]
                fallback_to_retained = existing_active_version is not None
                fail_audit_store = write_audit_store
                if fail_audit_store is None and persist_audit is not False:
                    if isinstance(effective_pointer_store, BatchAuditStore):
                        fail_audit_store = effective_pointer_store
                    elif lake_root.exists():
                        fail_audit_store = FileControlPlanePointerStore(lake_root)
                if fail_audit_store is not None:
                    gate_summary = self._build_gate_summary(
                        data_version=version,
                        source_mode=source_mode,
                        is_synthetic=effective_is_synthetic,
                        dry_run=dry_run,
                        gates_passed=False,
                        blocked_stage="publish",
                        retained_version=existing_active_version,
                        fallback_to_retained=fallback_to_retained,
                        pointer_action="RETAINED" if fallback_to_retained else "NONE",
                        gates=gates,
                        alerts=fail_alerts,
                        incremental_summary=pub_failed_inc_summary,
                    )
                    fail_audit_store.upsert_batch_audit(
                        BatchAuditRecord(
                            batch_id=effective_batch_id,
                            domain_id=self.pack.domain_id,
                            status="FAILED",
                            gate_summary=gate_summary,
                            row_counts=dict(current_row_counts),
                            started_at=started_at,
                            completed_at=dt.datetime.now(TZ_UTC8).isoformat(),
                        )
                    )
                self._dispatch_alerts(effective_notifier, fail_alerts, dry_run=False)
            raise

        partitions_manifest = pub_report.partitions_manifest
        carried_forward_partitions = 0
        rebuilt_partitions = 0
        if isinstance(partitions_manifest, Mapping):
            for item in partitions_manifest.get("items") or []:
                if not isinstance(item, Mapping):
                    continue
                if item.get("carriedForwardFromVersion"):
                    carried_forward_partitions += 1
                else:
                    rebuilt_partitions += 1

        incremental_summary: IncrementalRunSummary | None = None
        if sync_plan is not None:
            completed_state_at = dt.datetime.now(TZ_UTC8).isoformat()
            next_checkpoint = build_next_checkpoint(
                domain_id=self.pack.domain_id,
                scope=sync_plan.scope,
                version=version,
                batch_id=effective_batch_id,
                sync_plan=sync_plan,
                prior_checkpoint=prior_checkpoint,
                table_plans=table_plans,
                extract_stats=extract_stats_by_table,
                updated_at=completed_state_at,
            )
            checkpoint_updated = False
            committed_cp = next_checkpoint
            if not dry_run:
                committed_cp = IncrementalStateStore(effective_storage).commit_state(
                    domain_id=self.pack.domain_id,
                    is_synthetic=effective_is_synthetic,
                    checkpoint=next_checkpoint,
                    table_plans=table_plans,
                    prior_checkpoint=prior_checkpoint,
                    activate=bool(promote),
                )
                checkpoint_updated = bool(promote)
            incremental_summary = self._build_incremental_summary(
                sync_plan=sync_plan,
                delta_row_counts=delta_row_counts,
                merged_row_counts={slug: len(rows) for slug, rows in sources.items()},
                dirty_months=union_dirty_months,
                carried_forward_partitions=carried_forward_partitions,
                rebuilt_partitions=rebuilt_partitions,
                checkpoint=committed_cp if checkpoint_updated else prior_checkpoint,
                checkpoint_updated=checkpoint_updated,
                extract_stats_by_table=extract_stats_by_table,
            )

        pointer_action = "DRY_RUN" if dry_run else ("PROMOTED" if promote else "STAGED")
        completed_at = dt.datetime.now(TZ_UTC8).isoformat()
        passed_audit_store = write_audit_store
        if passed_audit_store is None and not dry_run and persist_audit is not False:
            if isinstance(effective_pointer_store, BatchAuditStore):
                passed_audit_store = effective_pointer_store
            elif lake_root.exists():
                passed_audit_store = FileControlPlanePointerStore(lake_root)
        audit_rec = None
        if passed_audit_store is not None:
            gate_summary = self._build_gate_summary(
                data_version=version,
                source_mode=source_mode,
                is_synthetic=effective_is_synthetic,
                dry_run=dry_run,
                gates_passed=True,
                blocked_stage=None,
                retained_version=None,
                fallback_to_retained=False,
                pointer_action=pointer_action,
                gates=gates,
                alerts=alerts,
                incremental_summary=incremental_summary,
            )
            audit_rec = BatchAuditRecord(
                batch_id=effective_batch_id,
                domain_id=self.pack.domain_id,
                status="PASSED",
                gate_summary=gate_summary,
                row_counts=dict(current_row_counts),
                started_at=started_at,
                completed_at=completed_at,
            )
            passed_audit_store.upsert_batch_audit(audit_rec)

        self._dispatch_alerts(effective_notifier, alerts, dry_run=dry_run)

        return PipelineRunReport(
            domain_id=self.pack.domain_id,
            data_version=version,
            dry_run=dry_run,
            gates=gates,
            gates_passed=True,
            active_rows=len(dwd_res.active_rows),
            excluded_rows=len(dwd_res.excluded_rows),
            artifact_count=len(all_artifacts),
            report_count=len(reports),
            pointer=pointer,
            source_mode=source_mode,
            is_synthetic=effective_is_synthetic,
            schema_validation=schema_validation,
            batch_id=effective_batch_id,
            retained_version=None,
            fallback_to_retained=False,
            blocked_stage=None,
            alerts=alerts,
            audit_record=audit_rec,
            reports=reports,
            taxonomy_manifest=pub_report.taxonomy_manifest,
            incremental_summary=incremental_summary,
            partitions_manifest=partitions_manifest,
        )
