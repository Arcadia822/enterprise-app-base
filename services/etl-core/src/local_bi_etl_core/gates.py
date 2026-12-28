from __future__ import annotations

import datetime as dt
import math
import os
from dataclasses import dataclass, replace
from typing import Any, Iterable, Mapping, Sequence

from feishu_bitable_kit import BindingValidationSummary, FieldBindingRegistry

from .protocols import (
    GateEvaluationContext,
    GateOutcome,
    GatePolicyConfig,
    GateSeverity,
    GateStage,
    QualityGate,
)

TZ_UTC8 = dt.timezone(dt.timedelta(hours=8))

DEFAULT_GATE3_MIN_BASELINE_ROWS = 20
ENV_GATE1_OPTIONAL_EMPTY_TABLES = "ETL_GATE1_OPTIONAL_EMPTY_TABLES"
ENV_GATE1_ALLOW_EMPTY_IN_ONBOARDING = "ETL_GATE1_ALLOW_EMPTY_IN_ONBOARDING"
ENV_GATE3_MIN_BASELINE_ROWS = "ETL_GATE3_MIN_BASELINE_ROWS"
ENV_GATE3_RESET_BASELINE = "ETL_GATE3_RESET_BASELINE"
ENV_GATE3_CUTOVER_MARKER = "ETL_GATE3_CUTOVER_MARKER"


def _parse_bool_env(raw: Any) -> bool:
    if isinstance(raw, bool):
        return raw
    if not isinstance(raw, str):
        return False
    return raw.strip().lower() in ("1", "true", "yes", "on")


def _parse_csv_env(raw: Any) -> tuple[str, ...]:
    if not isinstance(raw, str) or not raw.strip():
        return ()
    return tuple(dict.fromkeys(tok.strip() for tok in raw.split(",") if tok.strip()))


@dataclass(frozen=True)
class Gate3DriftConfig:
    max_drop_ratio: float = 0.20
    max_spike_multiplier: float = 3.0
    weekday_window: int = 7
    recent_fallback_window: int = 7
    min_baseline_rows: int = DEFAULT_GATE3_MIN_BASELINE_ROWS
    match_is_synthetic: bool = True
    check_total_rows: bool = True
    reset_baseline: bool = False
    cutover_marker: str | None = None
    optional_empty_tables: tuple[str, ...] = ()
    allow_empty_in_onboarding: bool = False

    def __post_init__(self) -> None:
        if isinstance(self.min_baseline_rows, bool) or self.min_baseline_rows < 1:
            raise ValueError("min_baseline_rows must be an integer >= 1")
        if (
            isinstance(self.max_drop_ratio, bool)
            or not math.isfinite(self.max_drop_ratio)
            or self.max_drop_ratio < 0.0
            or self.max_drop_ratio > 1.0
        ):
            raise ValueError("max_drop_ratio must be a finite float within [0.0, 1.0]")
        if (
            isinstance(self.max_spike_multiplier, bool)
            or not math.isfinite(self.max_spike_multiplier)
            or self.max_spike_multiplier <= 0.0
        ):
            raise ValueError("max_spike_multiplier must be a finite float > 0.0")


@dataclass(frozen=True)
class Gate4MappingConfig:
    required_key: str
    min_ratio: float = 0.99
    label: str = ""
    severity: GateSeverity = "blocking"


def _parse_iso_dt_utc8(raw: Any) -> dt.datetime | None:
    if isinstance(raw, dt.datetime):
        parsed = raw
    elif isinstance(raw, str) and raw.strip():
        text = raw.strip()
        if text.endswith("Z"):
            text = text[:-1] + "+00:00"
        try:
            parsed = dt.datetime.fromisoformat(text)
        except ValueError:
            return None
    else:
        return None
    if parsed.tzinfo is None:
        return parsed.replace(tzinfo=TZ_UTC8)
    return parsed.astimezone(TZ_UTC8)


def _extract_field(row: Mapping[str, Any], col: str) -> Any:
    fields = row.get("fields")
    if isinstance(fields, Mapping) and col in fields:
        return fields[col]
    return row.get(col)


def _is_missing_val(val: Any) -> bool:
    if val is None:
        return True
    if isinstance(val, str) and not val.strip():
        return True
    return False


def _normalize_key_component(val: Any) -> Any:
    if isinstance(val, list):
        return tuple(_normalize_key_component(item) for item in val)
    if isinstance(val, Mapping):
        return tuple(sorted((str(k), _normalize_key_component(v)) for k, v in val.items()))
    return val


def evaluate_gate1_sources(
    source_tables: dict[str, list[dict[str, Any]]],
    required_tables: Iterable[str],
    *,
    optional_empty_tables: Iterable[str] = (),
    allow_empty_in_onboarding: bool = False,
) -> GateOutcome:
    req_list = list(required_tables)
    optional_set = {str(name).strip() for name in optional_empty_tables if str(name).strip()}
    missing = [name for name in req_list if name not in source_tables]
    all_empty = [name for name in req_list if name in source_tables and len(source_tables[name]) == 0]
    allowed_empty = [
        name
        for name in all_empty
        if allow_empty_in_onboarding or name in optional_set
    ]
    blocking_empty = [name for name in all_empty if name not in allowed_empty]

    passed = not missing and not blocking_empty
    warnings: list[dict[str, Any]] = [
        {
            "kind": "optional_empty_table",
            "severity": "warning",
            "level": "WARN",
            "table": name,
            "reason": (
                "allow_empty_in_onboarding"
                if (allow_empty_in_onboarding and name not in optional_set)
                else "optional_empty_table"
            ),
        }
        for name in allowed_empty
    ]

    if passed and not warnings:
        detail = "all source tables ready"
    elif passed:
        detail = f"all required source tables ready ({len(warnings)} optional empty warning(s): {allowed_empty})"
    elif allowed_empty:
        detail = f"missing={missing}, empty={blocking_empty}, optional_empty_warnings={allowed_empty}"
    else:
        detail = f"missing={missing}, empty={blocking_empty}"

    issues: list[dict[str, Any]] = []
    for name in missing:
        issues.append({"kind": "missing_table", "severity": "blocking", "table": name})
    for name in blocking_empty:
        issues.append({"kind": "empty_table", "severity": "blocking", "table": name})
    issues.extend(warnings)

    return GateOutcome(
        gate_name="gate1_sources",
        passed=passed,
        detail=detail,
        metrics={
            "table_count": len(source_tables),
            "warning_count": len(warnings),
            "optional_empty_tables": allowed_empty,
            "allow_empty_in_onboarding": bool(allow_empty_in_onboarding),
            "warnings": warnings,
        },
        stage="pre_transform",
        severity="blocking",
        issues=issues,
    )


def evaluate_gate2_contracts(
    source_tables: dict[str, list[dict[str, Any]]],
    required_columns_by_table: dict[str, list[str]],
) -> GateOutcome:
    violations: list[str] = []
    issues: list[dict[str, Any]] = []
    for table_slug, cols in required_columns_by_table.items():
        rows = source_tables.get(table_slug) or []
        if not rows:
            continue
        sample = rows[0].get("fields", rows[0])
        for col in cols:
            if col not in sample:
                violations.append(f"{table_slug}.{col}")
                issues.append({"kind": "missing_column", "table": table_slug, "column": col})
    passed = len(violations) == 0
    return GateOutcome(
        gate_name="gate2_contracts",
        passed=passed,
        detail="contracts valid" if passed else f"missing columns: {violations}",
        metrics={"violation_count": len(violations)},
        stage="pre_transform",
        severity="blocking",
        issues=issues,
    )


def evaluate_gate2_field_bindings(
    registry: FieldBindingRegistry,
    live_fields_by_table: Mapping[str, list[dict[str, Any]]],
    *,
    require_live_type: bool = False,
) -> tuple[GateOutcome, BindingValidationSummary]:
    """Validate live table field metadata against immutable field_id bindings."""
    summary = registry.validate_all_tables(
        live_fields_by_table,
        require_live_type=require_live_type,
    )
    if summary.passed:
        if summary.warnings:
            detail = f"contracts valid ({len(summary.warnings)} warnings)"
        else:
            detail = "contracts valid"
    else:
        preview = "; ".join(
            f"{v.table_id}.{v.field_id}:{v.code}" for v in summary.violations[:5]
        )
        if len(summary.violations) > 5:
            preview += f" (+{len(summary.violations) - 5} more)"
        detail = f"binding violations ({len(summary.violations)}): {preview}"

    issues = [v.to_dict() for v in summary.violations]
    outcome = GateOutcome(
        gate_name="gate2_contracts",
        passed=summary.passed,
        detail=detail,
        metrics=summary.to_metrics(),
        stage="pre_transform",
        severity="blocking",
        issues=issues,
    )
    return outcome, summary


def evaluate_gate4_mapping(
    rows: list[dict[str, Any]],
    *,
    required_key: str,
    min_ratio: float = 0.99,
) -> GateOutcome:
    if not rows:
        return GateOutcome(
            gate_name="gate4_mapping",
            passed=True,
            detail="no rows to map",
            metrics={"ratio": 1.0},
            stage="post_transform",
            severity="blocking",
        )
    mapped = sum(1 for r in rows if bool(r.get(required_key)))
    ratio = mapped / len(rows)
    passed = ratio >= min_ratio
    issues: list[dict[str, Any]] = []
    if not passed:
        issues.append({
            "kind": "mapping_coverage_below_threshold",
            "required_key": required_key,
            "mapped": mapped,
            "total": len(rows),
            "ratio": round(ratio, 6),
            "min_ratio": min_ratio,
        })
    return GateOutcome(
        gate_name="gate4_mapping",
        passed=passed,
        detail=f"mapped={mapped}/{len(rows)} ({ratio:.4f})",
        metrics={"ratio": ratio, "mapped": mapped, "total": len(rows)},
        stage="post_transform",
        severity="blocking",
        issues=issues,
    )


@dataclass(frozen=True)
class _NormalizedAuditEntry:
    batch_id: str
    started_dt: dt.datetime
    row_counts: dict[str, int]
    cutover_marker: str | None = None
    baseline_reset: bool = False


def _extract_audit_attr(audit: Any, name: str, default: Any = None) -> Any:
    if isinstance(audit, Mapping):
        return audit.get(name, default)
    return getattr(audit, name, default)


def _extract_cutover_marker_from_summary(gate_summary: Mapping[str, Any]) -> str | None:
    raw = gate_summary.get("cutoverMarker") or gate_summary.get("gate3CutoverMarker")
    if isinstance(raw, str) and raw.strip():
        return raw.strip()
    gates = gate_summary.get("gates")
    if isinstance(gates, Sequence) and not isinstance(gates, (str, bytes, bytearray)):
        for item in gates:
            if not isinstance(item, Mapping):
                continue
            if item.get("gateName") == "gate3_row_drift":
                metrics = item.get("metrics")
                if isinstance(metrics, Mapping):
                    marker = metrics.get("cutover_marker")
                    if isinstance(marker, str) and marker.strip():
                        return marker.strip()
    return None


def _extract_baseline_reset_from_summary(gate_summary: Mapping[str, Any]) -> bool:
    if gate_summary.get("gate3BaselineReset") is True:
        return True
    gates = gate_summary.get("gates")
    if isinstance(gates, Sequence) and not isinstance(gates, (str, bytes, bytearray)):
        for item in gates:
            if not isinstance(item, Mapping):
                continue
            if item.get("gateName") == "gate3_row_drift":
                metrics = item.get("metrics")
                if isinstance(metrics, Mapping) and metrics.get("reset_baseline") is True:
                    return True
    return False


def evaluate_gate3_row_drift(
    current_row_counts: Mapping[str, int],
    historical_audits: Sequence[Any],
    *,
    config: Gate3DriftConfig | None = None,
    reference_time: dt.datetime | None = None,
    is_synthetic: bool = True,
    current_batch_id: str | None = None,
    env: Mapping[str, str] | None = None,
) -> GateOutcome:
    """Compare current source row counts against prior PASSED non-dry-run baseline batches."""
    env_map: Mapping[str, str] = os.environ if env is None else env
    cfg = config if config is not None else Gate3DriftConfig()
    if config is None or cfg.min_baseline_rows == DEFAULT_GATE3_MIN_BASELINE_ROWS:
        raw_env_min = str(env_map.get(ENV_GATE3_MIN_BASELINE_ROWS) or "").strip()
        if raw_env_min:
            try:
                env_min = int(raw_env_min)
            except ValueError as exc:
                raise ValueError(
                    f"Invalid {ENV_GATE3_MIN_BASELINE_ROWS}={raw_env_min!r}: must be integer >= 1"
                ) from exc
            cfg = replace(cfg, min_baseline_rows=env_min)

    reset_baseline = bool(cfg.reset_baseline) or _parse_bool_env(env_map.get(ENV_GATE3_RESET_BASELINE))
    cfg_marker = (
        cfg.cutover_marker.strip()
        if isinstance(cfg.cutover_marker, str) and cfg.cutover_marker.strip()
        else None
    )
    env_marker_raw = env_map.get(ENV_GATE3_CUTOVER_MARKER)
    env_marker = (
        env_marker_raw.strip()
        if isinstance(env_marker_raw, str) and env_marker_raw.strip()
        else None
    )
    cutover_marker = cfg_marker or env_marker

    ref_dt = _parse_iso_dt_utc8(reference_time) or dt.datetime.now(TZ_UTC8)

    eligible: list[_NormalizedAuditEntry] = []
    for audit in historical_audits:
        status = _extract_audit_attr(audit, "status")
        if status != "PASSED":
            continue
        gate_summary = _extract_audit_attr(audit, "gate_summary") or {}
        if not isinstance(gate_summary, Mapping):
            gate_summary = {}
        if gate_summary.get("dryRun") is True:
            continue
        batch_id = str(_extract_audit_attr(audit, "batch_id") or "")
        if current_batch_id is not None and batch_id == current_batch_id:
            continue
        if cfg.match_is_synthetic and bool(gate_summary.get("isSynthetic", True)) != bool(is_synthetic):
            continue
        started_dt = _parse_iso_dt_utc8(_extract_audit_attr(audit, "started_at"))
        if started_dt is None:
            continue
        raw_counts = _extract_audit_attr(audit, "row_counts") or {}
        if not isinstance(raw_counts, Mapping):
            continue
        parsed_counts: dict[str, int] = {}
        for k, v in raw_counts.items():
            if isinstance(v, bool):
                continue
            try:
                parsed_counts[str(k)] = int(v)
            except (TypeError, ValueError):
                continue
        eligible.append(
            _NormalizedAuditEntry(
                batch_id=batch_id,
                started_dt=started_dt,
                row_counts=parsed_counts,
                cutover_marker=_extract_cutover_marker_from_summary(gate_summary),
                baseline_reset=_extract_baseline_reset_from_summary(gate_summary),
            )
        )

    if reset_baseline:
        reset_warn = {
            "kind": "baseline_reset_cutover",
            "severity": "warning",
            "level": "WARN",
            "skipped_batches": len(eligible),
            "cutover_marker": cutover_marker,
            "detail": (
                f"Gate 3 baseline reset explicitly authorized; bypassed {len(eligible)} prior PASSED batch(es) "
                "to establish a fresh post-cutover baseline"
            ),
        }
        return GateOutcome(
            gate_name="gate3_row_drift",
            passed=True,
            detail=f"baseline reset authorized (skipped={len(eligible)} prior PASSED batch(es))",
            metrics={
                "baseline_mode": "baseline_reset",
                "baseline_batches": 0,
                "checked_keys": 0,
                "violations_count": 0,
                "min_baseline_rows": cfg.min_baseline_rows,
                "reset_baseline": True,
                "cutover_marker": cutover_marker,
                "skipped_historical_batches": len(eligible),
                "skipped_pre_reset_batches": 0,
                "warning_count": 1,
                "warnings": [reset_warn],
                "tables": {},
            },
            stage="pre_transform",
            severity="blocking",
            issues=[],
        )

    skipped_pre_cutover = 0
    if cutover_marker is not None:
        matched = [item for item in eligible if item.cutover_marker == cutover_marker]
        skipped_pre_cutover = len(eligible) - len(matched)
        eligible = matched

    eligible.sort(key=lambda item: (item.started_dt, item.batch_id), reverse=True)

    skipped_pre_reset = 0
    latest_reset_idx = next((idx for idx, item in enumerate(eligible) if item.baseline_reset), None)
    if latest_reset_idx is not None:
        kept = eligible[: latest_reset_idx + 1]
        skipped_pre_reset = len(eligible) - len(kept)
        eligible = kept

    target_weekday = ref_dt.weekday()
    same_weekday = [item for item in eligible if item.started_dt.weekday() == target_weekday][: cfg.weekday_window]
    if same_weekday:
        baseline_batches = same_weekday
        baseline_mode = "weekday_rolling_mean"
    elif eligible:
        baseline_batches = eligible[: cfg.recent_fallback_window]
        baseline_mode = "recent_fallback"
    else:
        baseline_batches = []
        baseline_mode = "cutover_cold_start" if cutover_marker is not None else "cold_start"

    if not baseline_batches:
        cutover_warnings: list[dict[str, Any]] = []
        if cutover_marker is not None:
            cutover_warnings.append(
                {
                    "kind": "cutover_cold_start",
                    "severity": "warning",
                    "level": "WARN",
                    "cutover_marker": cutover_marker,
                    "skipped_pre_cutover_batches": skipped_pre_cutover,
                    "detail": (
                        f"Gate 3 initialized new cutover epoch {cutover_marker!r} "
                        f"(ignored {skipped_pre_cutover} pre-cutover batch(es))"
                    ),
                }
            )
        return GateOutcome(
            gate_name="gate3_row_drift",
            passed=True,
            detail=(
                f"cutover cold start for marker={cutover_marker!r} (ignored={skipped_pre_cutover} prior batch(es))"
                if cutover_marker is not None
                else "cold start: no prior PASSED baseline batches"
            ),
            metrics={
                "baseline_mode": baseline_mode,
                "baseline_batches": 0,
                "checked_keys": 0,
                "violations_count": 0,
                "min_baseline_rows": cfg.min_baseline_rows,
                "reset_baseline": False,
                "cutover_marker": cutover_marker,
                "skipped_pre_cutover_batches": skipped_pre_cutover,
                "warning_count": len(cutover_warnings),
                "warnings": cutover_warnings,
                "tables": {},
            },
            stage="pre_transform",
            severity="blocking",
            issues=[],
        )

    raw_optional_empty = (
        cfg.optional_empty_tables
        if cfg.optional_empty_tables
        else _parse_csv_env(env_map.get(ENV_GATE1_OPTIONAL_EMPTY_TABLES))
    )
    optional_empty_keys: set[str] = set()
    for raw_t in raw_optional_empty:
        if not isinstance(raw_t, str):
            continue
        cleaned_t = raw_t.strip()
        if not cleaned_t:
            continue
        optional_empty_keys.add(cleaned_t if cleaned_t.startswith("source.") else f"source.{cleaned_t}")

    allow_empty_onboarding = bool(cfg.allow_empty_in_onboarding) or _parse_bool_env(
        env_map.get(ENV_GATE1_ALLOW_EMPTY_IN_ONBOARDING)
    )

    monitored_keys = sorted(
        k
        for k in current_row_counts
        if k.startswith("source.") or (cfg.check_total_rows and k == "source_total")
    )
    issues: list[dict[str, Any]] = []
    warnings: list[dict[str, Any]] = []
    tables_metrics: dict[str, dict[str, Any]] = {}

    for key in monitored_keys:
        hist_vals = [b.row_counts[key] for b in baseline_batches if key in b.row_counts]
        if not hist_vals:
            continue
        baseline_mean = sum(hist_vals) / len(hist_vals)
        if baseline_mean <= 0:
            continue
        current_val = int(current_row_counts[key])
        below_floor = baseline_mean < cfg.min_baseline_rows
        tables_metrics[key] = {
            "current_rows": current_val,
            "baseline_mean": round(baseline_mean, 4),
            "baseline_samples": len(hist_vals),
            "below_min_baseline_floor": below_floor,
        }

        if current_val == 0 and baseline_mean > 0:
            is_allowed_empty = (key in optional_empty_keys) or (
                allow_empty_onboarding and key.startswith("source.")
            )
            if is_allowed_empty:
                warnings.append({
                    "kind": "optional_empty_table",
                    "severity": "warning",
                    "level": "WARN",
                    "key": key,
                    "current_rows": current_val,
                    "baseline_mean": round(baseline_mean, 4),
                    "baseline_samples": len(hist_vals),
                    "reason": (
                        "allow_empty_in_onboarding"
                        if (allow_empty_onboarding and key not in optional_empty_keys)
                        else "optional_empty_table"
                    ),
                })
            else:
                issues.append({
                    "kind": "zero_row_collapse",
                    "key": key,
                    "current_rows": current_val,
                    "baseline_mean": round(baseline_mean, 4),
                    "baseline_samples": len(hist_vals),
                })
        elif not below_floor:
            drop_ratio = (baseline_mean - current_val) / baseline_mean
            if drop_ratio > cfg.max_drop_ratio:
                issues.append({
                    "kind": "row_count_drop",
                    "key": key,
                    "current_rows": current_val,
                    "baseline_mean": round(baseline_mean, 4),
                    "drop_ratio": round(drop_ratio, 6),
                    "max_drop_ratio": cfg.max_drop_ratio,
                    "baseline_samples": len(hist_vals),
                })

        if (not below_floor) and current_val > baseline_mean * cfg.max_spike_multiplier:
            issues.append({
                "kind": "row_count_spike",
                "key": key,
                "current_rows": current_val,
                "baseline_mean": round(baseline_mean, 4),
                "multiplier": round(current_val / baseline_mean, 6),
                "max_spike_multiplier": cfg.max_spike_multiplier,
                "baseline_samples": len(hist_vals),
            })

    passed = len(issues) == 0
    if passed:
        detail = f"row drift ok ({baseline_mode}, batches={len(baseline_batches)}, checked={len(tables_metrics)})"
    else:
        preview = "; ".join(f"{item['key']}:{item['kind']}" for item in issues[:5])
        if len(issues) > 5:
            preview += f" (+{len(issues) - 5} more)"
        detail = f"row drift violations ({len(issues)}): {preview}"

    return GateOutcome(
        gate_name="gate3_row_drift",
        passed=passed,
        detail=detail,
        metrics={
            "baseline_mode": baseline_mode,
            "baseline_batches": len(baseline_batches),
            "checked_keys": len(tables_metrics),
            "violations_count": len(issues),
            "min_baseline_rows": cfg.min_baseline_rows,
            "reset_baseline": False,
            "cutover_marker": cutover_marker,
            "skipped_pre_cutover_batches": skipped_pre_cutover,
            "skipped_pre_reset_batches": skipped_pre_reset,
            "warning_count": len(warnings),
            "warnings": warnings,
            "tables": tables_metrics,
        },
        stage="pre_transform",
        severity="blocking",
        issues=issues,
    )


class Gate1SourcesGate:
    """Core Gate 1: verifies expected upstream tables exist, are non-empty, and optionally within freshness SLA."""

    gate_name = "gate1_sources"
    stage: GateStage = "pre_transform"

    def __init__(
        self,
        policy: GatePolicyConfig | None = None,
        *,
        severity: GateSeverity = "blocking",
    ) -> None:
        self._policy = policy
        self.severity: GateSeverity = severity

    def evaluate(self, ctx: GateEvaluationContext) -> GateOutcome:
        required = (
            self._policy.required_tables
            if self._policy is not None and self._policy.required_tables is not None
            else ctx.expected_tables
        )
        optional_empty = (
            self._policy.optional_empty_tables
            if self._policy is not None and self._policy.optional_empty_tables
            else _parse_csv_env(os.environ.get(ENV_GATE1_OPTIONAL_EMPTY_TABLES))
        )
        allow_onboarding = (
            self._policy.allow_empty_in_onboarding
            if self._policy is not None and self._policy.allow_empty_in_onboarding
            else _parse_bool_env(os.environ.get(ENV_GATE1_ALLOW_EMPTY_IN_ONBOARDING))
        )
        base = evaluate_gate1_sources(
            ctx.lake_ctx.source_tables,
            required,
            optional_empty_tables=optional_empty,
            allow_empty_in_onboarding=allow_onboarding,
        )
        issues = list(base.issues)
        metrics = dict(base.metrics)

        max_age = self._policy.max_source_age_seconds if self._policy is not None else None
        if max_age is not None and ctx.snapshots:
            ref_dt = _parse_iso_dt_utc8(ctx.reference_time) or dt.datetime.now(TZ_UTC8)
            stale_count = 0
            for slug in required:
                snap = ctx.snapshots.get(slug)
                if snap is None:
                    continue
                fetched_dt = _parse_iso_dt_utc8(snap.fetched_at)
                if fetched_dt is None:
                    continue
                age_sec = (ref_dt - fetched_dt).total_seconds()
                if age_sec > max_age:
                    stale_count += 1
                    issues.append({
                        "kind": "stale_source",
                        "severity": "blocking",
                        "table": slug,
                        "age_seconds": round(age_sec, 3),
                        "max_source_age_seconds": max_age,
                    })
            metrics["stale_table_count"] = stale_count

        blocking_issues = [i for i in issues if i.get("severity", "blocking") != "warning"]
        passed = base.passed and len(blocking_issues) == 0
        detail = base.detail
        if base.passed and blocking_issues:
            detail = f"source freshness violations ({len(blocking_issues)})"
        return GateOutcome(
            gate_name=self.gate_name,
            passed=passed,
            detail=detail,
            metrics=metrics,
            stage=self.stage,
            severity=self.severity,
            issues=issues,
        )


class Gate2ContractsGate:
    """Core Gate 2: validates field bindings and optional null/PK/referential constraints."""

    gate_name = "gate2_contracts"
    stage: GateStage = "pre_transform"

    def __init__(
        self,
        policy: GatePolicyConfig | None = None,
        *,
        severity: GateSeverity = "blocking",
    ) -> None:
        self._policy = policy
        self.severity: GateSeverity = severity
        self.last_schema_validation: BindingValidationSummary | None = None

    def evaluate_with_summary(
        self,
        ctx: GateEvaluationContext,
    ) -> tuple[GateOutcome, BindingValidationSummary | None]:
        issues: list[dict[str, Any]] = []
        metrics: dict[str, Any] = {}
        detail = "contracts valid"
        passed = True
        schema_validation: BindingValidationSummary | None = None

        if ctx.registry is not None:
            fields_by_slug = (
                {slug: snap.fields for slug, snap in ctx.snapshots.items()}
                if ctx.snapshots is not None
                else {}
            )
            slug_map = ctx.table_slug_to_id or ctx.registry.table_slug_to_id
            live_fields_by_table_id = {
                slug_map[slug]: fields
                for slug, fields in fields_by_slug.items()
                if slug in slug_map
            }
            binding_outcome, schema_validation = evaluate_gate2_field_bindings(
                ctx.registry,
                live_fields_by_table_id,
                require_live_type=ctx.require_live_type,
            )
            passed = binding_outcome.passed
            detail = binding_outcome.detail
            metrics.update(binding_outcome.metrics)
            issues.extend(binding_outcome.issues)

        self.last_schema_validation = schema_validation

        policy_issues = self._evaluate_policy_checks(ctx.lake_ctx.source_tables)
        if policy_issues:
            issues.extend(policy_issues)
            passed = False
            metrics["policy_violation_count"] = len(policy_issues)
            if detail == "contracts valid" or detail.startswith("contracts valid ("):
                preview = "; ".join(
                    f"{item.get('table', item.get('child_table', '?'))}:{item['kind']}"
                    for item in policy_issues[:5]
                )
                detail = f"contract policy violations ({len(policy_issues)}): {preview}"

        outcome = GateOutcome(
            gate_name=self.gate_name,
            passed=passed,
            detail=detail,
            metrics=metrics,
            stage=self.stage,
            severity=self.severity,
            issues=issues,
        )
        return outcome, schema_validation

    def _evaluate_policy_checks(self, source_tables: Mapping[str, list[dict[str, Any]]]) -> list[dict[str, Any]]:
        if self._policy is None:
            return []
        issues: list[dict[str, Any]] = []

        for table_slug, cols in self._policy.not_null_columns.items():
            rows = source_tables.get(table_slug) or []
            for idx, row in enumerate(rows):
                for col in cols:
                    val = _extract_field(row, col)
                    if _is_missing_val(val):
                        issues.append({
                            "kind": "null_value",
                            "table": table_slug,
                            "column": col,
                            "row_index": idx,
                        })

        for table_slug, pk_cols in self._policy.primary_key_columns.items():
            if not pk_cols:
                continue
            rows = source_tables.get(table_slug) or []
            seen: set[tuple[Any, ...]] = set()
            for idx, row in enumerate(rows):
                raw_parts = [_extract_field(row, col) for col in pk_cols]
                if any(_is_missing_val(part) for part in raw_parts):
                    issues.append({
                        "kind": "null_primary_key",
                        "table": table_slug,
                        "columns": list(pk_cols),
                        "row_index": idx,
                    })
                    continue
                norm_key = tuple(_normalize_key_component(part) for part in raw_parts)
                if norm_key in seen:
                    issues.append({
                        "kind": "duplicate_primary_key",
                        "table": table_slug,
                        "columns": list(pk_cols),
                        "key": [str(part) for part in raw_parts],
                        "row_index": idx,
                    })
                else:
                    seen.add(norm_key)

        for child_table, fk_col, parent_table, pk_col in self._policy.referential_checks:
            parent_rows = source_tables.get(parent_table) or []
            parent_keys = {
                _normalize_key_component(_extract_field(r, pk_col))
                for r in parent_rows
                if not _is_missing_val(_extract_field(r, pk_col))
            }
            child_rows = source_tables.get(child_table) or []
            for idx, row in enumerate(child_rows):
                fk_val = _extract_field(row, fk_col)
                if _is_missing_val(fk_val):
                    continue
                if _normalize_key_component(fk_val) not in parent_keys:
                    issues.append({
                        "kind": "referential_integrity",
                        "child_table": child_table,
                        "fk_column": fk_col,
                        "parent_table": parent_table,
                        "pk_column": pk_col,
                        "fk_value": str(fk_val),
                        "row_index": idx,
                    })

        return issues

    def evaluate(self, ctx: GateEvaluationContext) -> GateOutcome:
        outcome, _ = self.evaluate_with_summary(ctx)
        return outcome


class Gate3RowDriftGate:
    """Core Gate 3: historical row-count drift & zero-row collapse guard."""

    gate_name = "gate3_row_drift"
    stage: GateStage = "pre_transform"

    def __init__(
        self,
        config: Gate3DriftConfig | None = None,
        *,
        severity: GateSeverity = "blocking",
    ) -> None:
        self._config = config or Gate3DriftConfig()
        self.severity: GateSeverity = severity

    def evaluate(self, ctx: GateEvaluationContext) -> GateOutcome:
        outcome = evaluate_gate3_row_drift(
            ctx.current_row_counts,
            ctx.historical_audits,
            config=self._config,
            reference_time=ctx.reference_time,
            is_synthetic=ctx.lake_ctx.is_synthetic,
            current_batch_id=ctx.batch_id,
        )
        return replace(outcome, severity=self.severity)


class Gate4MappingGate:
    """Core Gate 4: post-transform dimension/attribution mapping completeness gate."""

    gate_name = "gate4_mapping"
    stage: GateStage = "post_transform"

    def __init__(
        self,
        mapping_checks: Sequence[Gate4MappingConfig] = (),
        *,
        severity: GateSeverity = "blocking",
    ) -> None:
        self._checks = tuple(mapping_checks)
        self.severity: GateSeverity = severity

    def evaluate(self, ctx: GateEvaluationContext) -> GateOutcome:
        active_rows = ctx.lake_ctx.dwd_result.active_rows if ctx.lake_ctx.dwd_result is not None else []
        if not self._checks:
            if active_rows and "attribution_dept" in active_rows[0]:
                outcome = evaluate_gate4_mapping(active_rows, required_key="attribution_dept")
                return replace(outcome, stage=self.stage, severity=self.severity)
            return GateOutcome(
                gate_name=self.gate_name,
                passed=True,
                detail="no mapping checks applicable",
                metrics={"ratio": 1.0},
                stage=self.stage,
                severity=self.severity,
            )

        issues: list[dict[str, Any]] = []
        check_metrics: dict[str, Any] = {}
        worst_severity: GateSeverity = self.severity
        all_passed = True
        details: list[str] = []

        for chk in self._checks:
            res = evaluate_gate4_mapping(
                active_rows,
                required_key=chk.required_key,
                min_ratio=chk.min_ratio,
            )
            key_label = chk.label or chk.required_key
            check_metrics[key_label] = dict(res.metrics)
            details.append(f"{key_label}: {res.detail}")
            if not res.passed:
                all_passed = False
                for item in res.issues:
                    issues.append({**item, "label": key_label, "severity": chk.severity})

        if issues and not any(i.get("severity") == "blocking" for i in issues):
            worst_severity = "warning"
        elif issues:
            worst_severity = "blocking"

        first_ratio = next((m.get("ratio", 1.0) for m in check_metrics.values()), 1.0)
        return GateOutcome(
            gate_name=self.gate_name,
            passed=all_passed,
            detail="; ".join(details),
            metrics={"ratio": first_ratio, "checks": check_metrics},
            stage=self.stage,
            severity=worst_severity,
            issues=issues,
        )


class GateRunner:
    """Extensible registry and stage-scoped runner for core and domain quality gates."""

    def __init__(self, gates: Sequence[QualityGate] = ()) -> None:
        self._gates: list[QualityGate] = []
        self.register_many(gates)

    def register(self, gate: QualityGate) -> None:
        self._gates.append(gate)

    def register_many(self, gates: Sequence[QualityGate]) -> None:
        for gate in gates:
            self.register(gate)

    def list_gates(self, stage: GateStage | None = None) -> list[QualityGate]:
        if stage is None:
            return list(self._gates)
        return [g for g in self._gates if g.stage == stage]

    def run_stage(self, stage: GateStage, ctx: GateEvaluationContext) -> list[GateOutcome]:
        return [gate.evaluate(ctx) for gate in self.list_gates(stage)]

    @staticmethod
    def has_blocking_failure(outcomes: Sequence[GateOutcome]) -> bool:
        return any((not outcome.passed) and outcome.severity == "blocking" for outcome in outcomes)


__all__ = [
    "DEFAULT_GATE3_MIN_BASELINE_ROWS",
    "ENV_GATE1_ALLOW_EMPTY_IN_ONBOARDING",
    "ENV_GATE1_OPTIONAL_EMPTY_TABLES",
    "ENV_GATE3_CUTOVER_MARKER",
    "ENV_GATE3_MIN_BASELINE_ROWS",
    "ENV_GATE3_RESET_BASELINE",
    "Gate1SourcesGate",
    "Gate2ContractsGate",
    "Gate3DriftConfig",
    "Gate3RowDriftGate",
    "Gate4MappingConfig",
    "Gate4MappingGate",
    "GateRunner",
    "evaluate_gate1_sources",
    "evaluate_gate2_contracts",
    "evaluate_gate2_field_bindings",
    "evaluate_gate3_row_drift",
    "evaluate_gate4_mapping",
]
