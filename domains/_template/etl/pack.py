from __future__ import annotations

from pathlib import Path
from typing import Any, Mapping, Sequence

from local_bi_etl_core.runtime_kit import FieldBindingRegistry, MixedDateParser
from local_bi_etl_core import (
    AdsResult,
    BitableSchemaSpec,
    DwdResult,
    Gate4MappingConfig,
    GateEvaluationContext,
    GateOutcome,
    GatePolicyConfig,
    GateSeverity,
    GateStage,
    LakeContext,
    ParquetColumnSpec,
    QualityGate,
    ReportPayload,
    WarmupSliceTierSpec,
    build_search_doc,
)

from .bindings import (
    DEFAULT_TEMPLATE_SCHEMA_PATH,
    load_template_bindings,
)
from .fixtures import generate_template_synthetic_fixtures


def _read_record_value(
    rec: Mapping[str, Any],
    fields: Mapping[str, Any],
    canonical: Mapping[str, Any],
    field_key: str,
    canonical_key: str,
) -> Any:
    if field_key in fields:
        return fields[field_key]
    if canonical_key in canonical:
        return canonical[canonical_key]
    return rec.get(canonical_key)


class SyntheticConsistencyGate:
    """Post-transform domain gate verifying synthetic flag parity and non-empty source_id."""

    gate_name = "template_synthetic_consistency"
    stage: GateStage = "post_transform"
    severity: GateSeverity = "blocking"

    def evaluate(self, ctx: GateEvaluationContext) -> GateOutcome:
        dwd = ctx.lake_ctx.dwd_result
        active_rows = dwd.active_rows if dwd is not None else []
        expected_synthetic = bool(ctx.lake_ctx.is_synthetic)
        issues: list[dict[str, Any]] = []

        for idx, row in enumerate(active_rows):
            sid = str(row.get("source_id") or "").strip()
            if not sid:
                issues.append({
                    "kind": "missing_source_id",
                    "row_index": idx,
                })
            if "is_synthetic" not in row or bool(row["is_synthetic"]) is not expected_synthetic:
                issues.append({
                    "kind": "is_synthetic_mismatch",
                    "row_index": idx,
                    "source_id": sid,
                    "expected": expected_synthetic,
                    "actual": row.get("is_synthetic"),
                })

        passed = len(issues) == 0
        detail = (
            f"all {len(active_rows)} active rows match is_synthetic={expected_synthetic}"
            if passed
            else f"synthetic consistency violations ({len(issues)})"
        )
        return GateOutcome(
            gate_name=self.gate_name,
            passed=passed,
            detail=detail,
            metrics={
                "checked_rows": len(active_rows),
                "violation_count": len(issues),
                "expected_is_synthetic": expected_synthetic,
            },
            stage=self.stage,
            severity=self.severity,
            issues=issues,
        )


def _build_parquet_schema(
    *fields: tuple[str, str],
) -> tuple[ParquetColumnSpec, ...]:
    specs: list[ParquetColumnSpec] = []
    for name, kind in fields:
        if kind == "utf8":
            specs.append(ParquetColumnSpec(name=name, physical_type="BYTE_ARRAY", nullable=True, logical_utf8=True))
        elif kind == "double":
            specs.append(ParquetColumnSpec(name=name, physical_type="DOUBLE", nullable=True))
        elif kind == "int64":
            specs.append(ParquetColumnSpec(name=name, physical_type="INT64", nullable=True))
        elif kind == "bool":
            specs.append(ParquetColumnSpec(name=name, physical_type="BOOLEAN", nullable=True))
        else:
            raise ValueError(f"Unsupported template column kind: {kind!r}")
    return tuple(specs)


TEMPLATE_ARTIFACT_SCHEMAS: dict[str, tuple[ParquetColumnSpec, ...]] = {
    "ads/summary_cube": _build_parquet_schema(
        ("biz_month", "utf8"),
        ("dept", "utf8"),
        ("attribution_dept", "utf8"),
        ("record_count", "int64"),
        ("metric_total", "double"),
        ("is_synthetic", "bool"),
    ),
    "dwd/active_rows": _build_parquet_schema(
        ("source_id", "utf8"),
        ("attribution_dept", "utf8"),
        ("category", "utf8"),
        ("status", "utf8"),
        ("biz_date", "utf8"),
        ("biz_month", "utf8"),
        ("metric_value", "double"),
        ("owner_name", "utf8"),
        ("is_synthetic", "bool"),
        ("_search_doc", "utf8"),
    ),
}


class TemplateDomainPack:
    domain_id = "template-demo"
    bitable_schema = BitableSchemaSpec(
        schema_path=str(DEFAULT_TEMPLATE_SCHEMA_PATH),
    )
    lake_artifacts: Sequence[str] = ("ads/summary_cube",)
    prewarm_slices: Sequence[str] = ("summary_cube",)
    artifact_schemas: Mapping[str, Sequence[ParquetColumnSpec]] = TEMPLATE_ARTIFACT_SCHEMAS

    def materialize_synthetic_sources(self, output_dir: Path) -> Path:
        """Materialize pure-synthetic template JSON source fixtures into output_dir."""
        target_dir = Path(output_dir)
        generate_template_synthetic_fixtures(target_dir)
        return target_dir

    def get_artifact_schemas(self) -> Mapping[str, Sequence[ParquetColumnSpec]]:
        return self.artifact_schemas

    def get_binding_registry(
        self,
        *,
        bindings_path: Path | str | None = None,
        app_token: str | None = None,
    ) -> tuple[FieldBindingRegistry, dict[str, str]]:
        registry, slug_to_id, _ = load_template_bindings(
            bindings_path=bindings_path,
            app_token=app_token,
        )
        return registry, slug_to_id

    def resolve_binding_config(
        self,
        *,
        bindings_path: Path | str | None = None,
        app_token: str | None = None,
    ) -> tuple[FieldBindingRegistry, dict[str, str], str]:
        return load_template_bindings(
            bindings_path=bindings_path,
            app_token=app_token,
        )

    def transform_dwd(self, ctx: LakeContext) -> DwdResult:
        is_synthetic = bool(ctx.is_synthetic)
        active_rows: list[dict[str, Any]] = []
        excluded_rows: list[dict[str, Any]] = []

        for rec in ctx.source_tables.get("work_items", []):
            raw_fields = rec.get("fields")
            fields: Mapping[str, Any] = raw_fields if isinstance(raw_fields, Mapping) else rec
            raw_canonical = rec.get("canonical_fields")
            canonical: Mapping[str, Any] = raw_canonical if isinstance(raw_canonical, Mapping) else {}

            source_id = str(
                rec.get("source_id")
                or _read_record_value(rec, fields, canonical, "SourceID", "source_key")
                or ""
            ).strip()
            dept = str(
                _read_record_value(rec, fields, canonical, "Department", "attribution_dept") or ""
            ).strip()
            category = str(
                _read_record_value(rec, fields, canonical, "Category", "category") or ""
            ).strip()
            status = str(
                _read_record_value(rec, fields, canonical, "Status", "status") or ""
            ).strip().upper()
            raw_date = _read_record_value(rec, fields, canonical, "BizDate", "biz_date")
            biz_date = MixedDateParser.parse(raw_date).iso_date
            raw_metric = _read_record_value(rec, fields, canonical, "MetricValue", "metric_value")
            metric_value = round(float(raw_metric or 0.0), 2)
            owner_name = str(
                _read_record_value(rec, fields, canonical, "OwnerName", "owner_name") or ""
            ).strip()

            if status == "ARCHIVED":
                excluded_rows.append({
                    "source_id": source_id,
                    "attribution_dept": dept,
                    "status": status,
                    "reason": "ARCHIVED",
                    "is_synthetic": is_synthetic,
                })
                continue

            if not biz_date:
                raise ValueError(f"Missing or invalid BizDate on work_item {source_id!r}: {raw_date!r}")

            biz_month = biz_date[:7]
            active_rows.append({
                "source_id": source_id,
                "attribution_dept": dept,
                "category": category,
                "status": status,
                "biz_date": biz_date,
                "biz_month": biz_month,
                "metric_value": metric_value,
                "owner_name": owner_name,
                "is_synthetic": is_synthetic,
                "_search_doc": build_search_doc([
                    source_id,
                    dept,
                    category,
                    status,
                    biz_date,
                    owner_name,
                    metric_value,
                ]),
            })

        return DwdResult(active_rows=active_rows, excluded_rows=excluded_rows)

    def build_ads(self, ctx: LakeContext) -> AdsResult:
        assert ctx.dwd_result is not None
        is_synthetic = bool(ctx.is_synthetic)
        buckets: dict[tuple[str, str], dict[str, Any]] = {}

        for row in ctx.dwd_result.active_rows:
            biz_month = str(row["biz_month"])
            dept = str(row["attribution_dept"])
            key = (biz_month, dept)
            entry = buckets.setdefault(key, {"count": 0, "metric_total": 0.0})
            entry["count"] += 1
            entry["metric_total"] += float(row["metric_value"])

        summary_cube = [
            {
                "biz_month": biz_month,
                "dept": dept,
                "attribution_dept": dept,
                "record_count": entry["count"],
                "metric_total": round(entry["metric_total"], 2),
                "is_synthetic": is_synthetic,
            }
            for (biz_month, dept), entry in sorted(buckets.items())
        ]
        return AdsResult(artifacts={"ads/summary_cube": summary_cube})

    def get_quality_gates(self) -> Sequence[QualityGate]:
        return (SyntheticConsistencyGate(),)

    def get_warmup_tiers(self) -> Sequence[WarmupSliceTierSpec]:
        return (
            WarmupSliceTierSpec(
                slice_name="summary_cube",
                tier=1,
                priority=1,
                artifact="ads/summary_cube.parquet",
                edge_cacheable=True,
                formats=("parquet", "json"),
            ),
            WarmupSliceTierSpec(
                slice_name="row_detail",
                tier=3,
                priority=1,
                artifact="dwd/active_rows.parquet",
                edge_cacheable=False,
                formats=("parquet", "json"),
            ),
        )

    def get_gate_policy_config(self) -> GatePolicyConfig:
        return GatePolicyConfig(
            mapping_checks=(
                Gate4MappingConfig(
                    required_key="attribution_dept",
                    min_ratio=0.99,
                    label="attribution_dept",
                ),
            ),
        )

    def render_daily_reports(self, ctx: LakeContext, report_date: str) -> Sequence[ReportPayload]:
        assert ctx.ads_result is not None
        is_synthetic = bool(ctx.is_synthetic)
        by_dept: dict[str, dict[str, Any]] = {}
        for item in ctx.ads_result.artifacts["ads/summary_cube"]:
            dept = str(item["attribution_dept"])
            bucket = by_dept.setdefault(
                dept,
                {
                    "dept": dept,
                    "attribution_dept": dept,
                    "record_count": 0,
                    "metric_total": 0.0,
                    "months": [],
                },
            )
            bucket["record_count"] += int(item.get("record_count", 0))
            bucket["metric_total"] = round(
                bucket["metric_total"] + float(item.get("metric_total", 0.0)),
                2,
            )
            month = str(item.get("biz_month") or "")
            if month and month not in bucket["months"]:
                bucket["months"].append(month)

        payloads: list[ReportPayload] = []
        for dept, summary in sorted(by_dept.items()):
            rendered_zh = (
                f"[{dept}] {report_date} 合成示例日报：有效工单 {summary['record_count']} 条，"
                f"指标合计 {summary['metric_total']:.2f}。"
            )
            rendered_en = (
                f"[{dept}] {report_date} Starter Summary: {summary['record_count']} active work items, "
                f"metric total {summary['metric_total']:.2f}."
            )
            payloads.append(
                ReportPayload(
                    target_key=dept,
                    title=f"Starter Operations Daily {report_date} ({dept})",
                    summary=summary,
                    report_scope="department",
                    report_date=report_date,
                    data_cutoff_date=report_date,
                    is_synthetic=is_synthetic,
                    rendered_zh=rendered_zh,
                    rendered_en=rendered_en,
                )
            )
        return payloads


__all__ = [
    "SyntheticConsistencyGate",
    "TemplateDomainPack",
]
