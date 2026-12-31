"""Domain-agnostic ETL Domain Pack SPI conformance validator."""

from __future__ import annotations

import json
import re
from collections.abc import Iterable, Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from .runtime_kit import (
    FieldBindingRegistry,
    TableSyncSpec,
    is_field_binding_registry,
    is_table_sync_spec,
)

from .protocols import BitableSchemaSpec, EtlDomainPack, QualityGate, WarmupSliceTierSpec

_DOMAIN_ID_RE = re.compile(r"^[a-z][a-z0-9-]{1,31}$")
_VALID_GATE_STAGES = frozenset(("pre_transform", "post_transform"))
_VALID_GATE_SEVERITIES = frozenset(("blocking", "warning"))
_VALID_WARMUP_TIERS = frozenset((1, 2, 3))
_VALID_WARMUP_FORMATS = frozenset(("parquet", "json"))


@dataclass(frozen=True)
class SpiValidationIssue:
    code: str
    path: str
    message: str

    def to_dict(self) -> dict[str, str]:
        return {
            "code": self.code,
            "path": self.path,
            "message": self.message,
        }


@dataclass(frozen=True)
class SpiValidationResult:
    ok: bool
    issues: tuple[SpiValidationIssue, ...]

    def to_dict(self) -> dict[str, Any]:
        return {
            "ok": self.ok,
            "issues": [issue.to_dict() for issue in self.issues],
        }


def _is_non_empty_str(value: Any) -> bool:
    return isinstance(value, str) and bool(value.strip())


def _is_non_string_sequence(value: Any) -> bool:
    return isinstance(value, Sequence) and not isinstance(value, (str, bytes, bytearray))


def _is_safe_relative_lake_path(value: str) -> bool:
    if "\0" in value or "\\" in value or value.startswith("/"):
        return False
    if value != value.strip() or any(ord(ch) < 0x20 or ord(ch) == 0x7F for ch in value):
        return False
    return all(seg not in ("", ".", "..") for seg in value.split("/"))


def _is_valid_int(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def _are_valid_warmup_formats(formats: Any) -> bool:
    if not _is_non_string_sequence(formats) or len(formats) == 0:
        return False
    return all(isinstance(fmt, str) and fmt in _VALID_WARMUP_FORMATS for fmt in formats)


def _validate_pack_warmup_tiers(
    pack: Any,
    declared_slices: set[str] | None,
    issues: list[SpiValidationIssue],
) -> None:
    if not hasattr(pack, "get_warmup_tiers"):
        return
    get_tiers = getattr(pack, "get_warmup_tiers", None)
    if not callable(get_tiers):
        issues.append(
            SpiValidationIssue(
                code="ETL_INVALID_WARMUP_TIERS_METHOD",
                path="get_warmup_tiers",
                message="get_warmup_tiers must be callable",
            )
        )
        return

    try:
        tiers_raw = get_tiers()
    except Exception as exc:
        issues.append(
            SpiValidationIssue(
                code="ETL_WARMUP_TIERS_CALL_FAILED",
                path="get_warmup_tiers",
                message=f"get_warmup_tiers() raised {type(exc).__name__}: {exc}",
            )
        )
        return

    if isinstance(tiers_raw, (str, bytes, Mapping)) or not isinstance(tiers_raw, Iterable):
        issues.append(
            SpiValidationIssue(
                code="ETL_INVALID_WARMUP_TIERS_RETURN",
                path="get_warmup_tiers",
                message="get_warmup_tiers() must return a sequence of WarmupSliceTierSpec",
            )
        )
        return

    try:
        tiers_list = list(tiers_raw)
    except Exception as exc:
        issues.append(
            SpiValidationIssue(
                code="ETL_WARMUP_TIERS_ITER_FAILED",
                path="get_warmup_tiers",
                message=f"iterating get_warmup_tiers() raised {type(exc).__name__}: {exc}",
            )
        )
        return

    if len(tiers_list) == 0:
        issues.append(
            SpiValidationIssue(
                code="ETL_EMPTY_WARMUP_TIERS",
                path="get_warmup_tiers",
                message="get_warmup_tiers() must return at least one WarmupSliceTierSpec",
            )
        )
        return

    seen_slices: set[str] = set()
    for idx, spec in enumerate(tiers_list):
        s_path = f"get_warmup_tiers[{idx}]"
        if not isinstance(spec, WarmupSliceTierSpec):
            issues.append(
                SpiValidationIssue(
                    code="ETL_INVALID_WARMUP_TIER_SPEC",
                    path=s_path,
                    message="get_warmup_tiers entry must be a WarmupSliceTierSpec",
                )
            )
            continue

        if not _is_non_empty_str(spec.slice_name):
            issues.append(
                SpiValidationIssue(
                    code="ETL_INVALID_WARMUP_SLICE_NAME",
                    path=f"{s_path}.slice_name",
                    message="WarmupSliceTierSpec.slice_name must be a non-empty string",
                )
            )
        else:
            if spec.slice_name in seen_slices:
                issues.append(
                    SpiValidationIssue(
                        code="ETL_DUPLICATE_WARMUP_SLICE",
                        path=f"{s_path}.slice_name",
                        message=f"duplicate warmup slice_name {spec.slice_name!r}",
                    )
                )
            seen_slices.add(spec.slice_name)
            if declared_slices is not None and spec.slice_name not in declared_slices:
                issues.append(
                    SpiValidationIssue(
                        code="ETL_WARMUP_SLICE_UNDECLARED",
                        path=f"{s_path}.slice_name",
                        message=f"warmup slice {spec.slice_name!r} is not declared in manifest['slices']",
                    )
                )

        if not _is_valid_int(spec.tier) or spec.tier not in _VALID_WARMUP_TIERS:
            issues.append(
                SpiValidationIssue(
                    code="ETL_INVALID_WARMUP_TIER",
                    path=f"{s_path}.tier",
                    message="WarmupSliceTierSpec.tier must be 1, 2, or 3",
                )
            )

        if not _is_valid_int(spec.priority) or spec.priority < 1:
            issues.append(
                SpiValidationIssue(
                    code="ETL_INVALID_WARMUP_PRIORITY",
                    path=f"{s_path}.priority",
                    message="WarmupSliceTierSpec.priority must be a positive integer",
                )
            )

        if spec.artifact is not None and (
            not _is_non_empty_str(spec.artifact) or not _is_safe_relative_lake_path(spec.artifact)
        ):
            issues.append(
                SpiValidationIssue(
                    code="ETL_UNSAFE_WARMUP_ARTIFACT",
                    path=f"{s_path}.artifact",
                    message=f"WarmupSliceTierSpec.artifact {spec.artifact!r} must be a safe relative path",
                )
            )

        if not isinstance(spec.edge_cacheable, bool):
            issues.append(
                SpiValidationIssue(
                    code="ETL_INVALID_WARMUP_EDGE_CACHEABLE",
                    path=f"{s_path}.edge_cacheable",
                    message="WarmupSliceTierSpec.edge_cacheable must be a boolean",
                )
            )

        if not _are_valid_warmup_formats(spec.formats):
            issues.append(
                SpiValidationIssue(
                    code="ETL_INVALID_WARMUP_FORMATS",
                    path=f"{s_path}.formats",
                    message="WarmupSliceTierSpec.formats must be a non-empty subset of {'parquet', 'json'}",
                )
            )


def _validate_pack_incremental_specs(
    pack: Any,
    issues: list[SpiValidationIssue],
) -> None:
    if not hasattr(pack, "get_incremental_table_specs"):
        return
    get_specs = getattr(pack, "get_incremental_table_specs", None)
    if not callable(get_specs):
        issues.append(
            SpiValidationIssue(
                code="ETL_INVALID_INCREMENTAL_SPECS_METHOD",
                path="get_incremental_table_specs",
                message="get_incremental_table_specs must be callable",
            )
        )
        return

    try:
        specs_raw = get_specs()
    except Exception as exc:
        issues.append(
            SpiValidationIssue(
                code="ETL_INCREMENTAL_SPECS_CALL_FAILED",
                path="get_incremental_table_specs",
                message=f"get_incremental_table_specs() raised {type(exc).__name__}: {exc}",
            )
        )
        return

    if isinstance(specs_raw, (str, bytes, Mapping)) or not isinstance(specs_raw, Iterable):
        issues.append(
            SpiValidationIssue(
                code="ETL_INVALID_INCREMENTAL_SPECS_RETURN",
                path="get_incremental_table_specs",
                message="get_incremental_table_specs() must return a sequence of TableSyncSpec",
            )
        )
        return

    try:
        specs_list = list(specs_raw)
    except Exception as exc:
        issues.append(
            SpiValidationIssue(
                code="ETL_INCREMENTAL_SPECS_ITER_FAILED",
                path="get_incremental_table_specs",
                message=f"iterating get_incremental_table_specs() raised {type(exc).__name__}: {exc}",
            )
        )
        return

    if len(specs_list) == 0:
        issues.append(
            SpiValidationIssue(
                code="ETL_EMPTY_INCREMENTAL_SPECS",
                path="get_incremental_table_specs",
                message="get_incremental_table_specs() must return at least one TableSyncSpec",
            )
        )
        return

    seen_slugs: set[str] = set()
    for idx, spec in enumerate(specs_list):
        s_path = f"get_incremental_table_specs[{idx}]"
        if not is_table_sync_spec(spec):
            issues.append(
                SpiValidationIssue(
                    code="ETL_INVALID_INCREMENTAL_SPEC",
                    path=s_path,
                    message="get_incremental_table_specs entry must be a TableSyncSpec",
                )
            )
            continue

        if not _is_non_empty_str(spec.table_slug):
            issues.append(
                SpiValidationIssue(
                    code="ETL_INVALID_INCREMENTAL_TABLE_SLUG",
                    path=f"{s_path}.table_slug",
                    message="TableSyncSpec.table_slug must be a non-empty string",
                )
            )
            continue

        if spec.table_slug in seen_slugs:
            issues.append(
                SpiValidationIssue(
                    code="ETL_DUPLICATE_INCREMENTAL_TABLE_SLUG",
                    path=f"{s_path}.table_slug",
                    message=f"duplicate incremental table_slug {spec.table_slug!r}",
                )
            )
        seen_slugs.add(spec.table_slug)


def _validate_manifest_warmup(
    warmup_cfg: Any,
    declared_slices: set[str] | None,
    issues: list[SpiValidationIssue],
) -> None:
    if not isinstance(warmup_cfg, Mapping):
        issues.append(
            SpiValidationIssue(
                code="ETL_MANIFEST_INVALID_WARMUP",
                path="manifest.warmup",
                message="manifest.warmup must be an object",
            )
        )
        return

    schema_version = warmup_cfg.get("schemaVersion")
    if not _is_valid_int(schema_version) or schema_version != 1:
        issues.append(
            SpiValidationIssue(
                code="ETL_MANIFEST_INVALID_WARMUP_SCHEMA_VERSION",
                path="manifest.warmup.schemaVersion",
                message="manifest.warmup.schemaVersion must be 1",
            )
        )

    if "defaultConcurrency" in warmup_cfg and warmup_cfg["defaultConcurrency"] is not None:
        dc = warmup_cfg["defaultConcurrency"]
        if not _is_valid_int(dc) or dc < 1:
            issues.append(
                SpiValidationIssue(
                    code="ETL_MANIFEST_INVALID_WARMUP_CONCURRENCY",
                    path="manifest.warmup.defaultConcurrency",
                    message="manifest.warmup.defaultConcurrency must be a positive integer",
                )
            )

    if "defaultRetryAttempts" in warmup_cfg and warmup_cfg["defaultRetryAttempts"] is not None:
        dr = warmup_cfg["defaultRetryAttempts"]
        if not _is_valid_int(dr) or dr < 0:
            issues.append(
                SpiValidationIssue(
                    code="ETL_MANIFEST_INVALID_WARMUP_RETRIES",
                    path="manifest.warmup.defaultRetryAttempts",
                    message="manifest.warmup.defaultRetryAttempts must be a non-negative integer",
                )
            )

    tiers = warmup_cfg.get("tiers")
    if not _is_non_string_sequence(tiers) or len(tiers) == 0:
        issues.append(
            SpiValidationIssue(
                code="ETL_MANIFEST_INVALID_WARMUP_TIERS",
                path="manifest.warmup.tiers",
                message="manifest.warmup.tiers must be a non-empty list",
            )
        )
        return

    seen_slices: set[str] = set()
    for idx, entry in enumerate(tiers):
        e_path = f"manifest.warmup.tiers[{idx}]"
        if not isinstance(entry, Mapping):
            issues.append(
                SpiValidationIssue(
                    code="ETL_MANIFEST_INVALID_WARMUP_ENTRY",
                    path=e_path,
                    message="manifest.warmup.tiers entry must be an object",
                )
            )
            continue

        slice_name = entry.get("slice")
        if not _is_non_empty_str(slice_name):
            issues.append(
                SpiValidationIssue(
                    code="ETL_MANIFEST_INVALID_WARMUP_SLICE",
                    path=f"{e_path}.slice",
                    message="manifest.warmup.tiers[].slice must be a non-empty string",
                )
            )
        else:
            if slice_name in seen_slices:
                issues.append(
                    SpiValidationIssue(
                        code="ETL_MANIFEST_DUPLICATE_WARMUP_SLICE",
                        path=f"{e_path}.slice",
                        message=f"duplicate warmup slice {slice_name!r} in manifest.warmup.tiers",
                    )
                )
            seen_slices.add(slice_name)
            if declared_slices is not None and slice_name not in declared_slices:
                issues.append(
                    SpiValidationIssue(
                        code="ETL_MANIFEST_WARMUP_SLICE_UNDECLARED",
                        path=f"{e_path}.slice",
                        message=f"manifest.warmup slice {slice_name!r} is not declared in manifest['slices']",
                    )
                )

        tier = entry.get("tier")
        if not _is_valid_int(tier) or tier not in _VALID_WARMUP_TIERS:
            issues.append(
                SpiValidationIssue(
                    code="ETL_MANIFEST_INVALID_WARMUP_TIER",
                    path=f"{e_path}.tier",
                    message="manifest.warmup.tiers[].tier must be 1, 2, or 3",
                )
            )

        priority = entry.get("priority")
        if not _is_valid_int(priority) or priority < 1:
            issues.append(
                SpiValidationIssue(
                    code="ETL_MANIFEST_INVALID_WARMUP_PRIORITY",
                    path=f"{e_path}.priority",
                    message="manifest.warmup.tiers[].priority must be a positive integer",
                )
            )

        if "artifact" in entry and entry["artifact"] is not None:
            art = entry["artifact"]
            if not _is_non_empty_str(art) or not _is_safe_relative_lake_path(art):
                issues.append(
                    SpiValidationIssue(
                        code="ETL_MANIFEST_UNSAFE_WARMUP_ARTIFACT",
                        path=f"{e_path}.artifact",
                        message=f"manifest.warmup.tiers[].artifact {art!r} must be a safe relative path",
                    )
                )

        if "edgeCacheable" in entry and entry["edgeCacheable"] is not None:
            if not isinstance(entry["edgeCacheable"], bool):
                issues.append(
                    SpiValidationIssue(
                        code="ETL_MANIFEST_INVALID_WARMUP_EDGE_CACHEABLE",
                        path=f"{e_path}.edgeCacheable",
                        message="manifest.warmup.tiers[].edgeCacheable must be a boolean",
                    )
                )

        if "formats" in entry and entry["formats"] is not None:
            if not _are_valid_warmup_formats(entry["formats"]):
                issues.append(
                    SpiValidationIssue(
                        code="ETL_MANIFEST_INVALID_WARMUP_FORMATS",
                        path=f"{e_path}.formats",
                        message="manifest.warmup.tiers[].formats must be a non-empty subset of {'parquet', 'json'}",
                    )
                )


def _validate_bitable_schema(schema: Any, issues: list[SpiValidationIssue]) -> None:
    if not isinstance(schema, BitableSchemaSpec):
        issues.append(
            SpiValidationIssue(
                code="ETL_INVALID_BITABLE_SCHEMA",
                path="bitable_schema",
                message="bitable_schema must be an instance of BitableSchemaSpec",
            )
        )
        return

    if not _is_non_empty_str(schema.schema_path):
        issues.append(
            SpiValidationIssue(
                code="ETL_INVALID_SCHEMA_PATH",
                path="bitable_schema.schema_path",
                message="bitable_schema.schema_path must be a non-empty string",
            )
        )
        return

    schema_file = Path(schema.schema_path)
    if not schema_file.is_file():
        issues.append(
            SpiValidationIssue(
                code="ETL_SCHEMA_FILE_NOT_FOUND",
                path="bitable_schema.schema_path",
                message=f"bitable schema file does not exist: {schema.schema_path}",
            )
        )
        return

    try:
        parsed = json.loads(schema_file.read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError, json.JSONDecodeError) as exc:
        issues.append(
            SpiValidationIssue(
                code="ETL_SCHEMA_INVALID_JSON",
                path="bitable_schema.schema_path",
                message=f"failed to parse bitable schema JSON: {exc}",
            )
        )
        return

    if not isinstance(parsed, Mapping):
        issues.append(
            SpiValidationIssue(
                code="ETL_SCHEMA_INVALID_ROOT",
                path="bitable_schema.schema_path",
                message="bitable schema JSON root must be an object",
            )
        )
        return

    bases = parsed.get("bases")
    if not isinstance(bases, list) or len(bases) == 0:
        issues.append(
            SpiValidationIssue(
                code="ETL_SCHEMA_MISSING_BASES",
                path="bitable_schema.schema_path.bases",
                message="bitable schema JSON must contain a non-empty 'bases' array",
            )
        )
        return

    total_tables = 0
    for base_idx, base in enumerate(bases):
        if not isinstance(base, Mapping):
            issues.append(
                SpiValidationIssue(
                    code="ETL_SCHEMA_INVALID_BASE",
                    path=f"bitable_schema.bases[{base_idx}]",
                    message="base entry must be a JSON object",
                )
            )
            continue
        tables = base.get("tables")
        if not isinstance(tables, list):
            issues.append(
                SpiValidationIssue(
                    code="ETL_SCHEMA_INVALID_TABLES",
                    path=f"bitable_schema.bases[{base_idx}].tables",
                    message="base.tables must be a JSON array",
                )
            )
            continue
        for tbl_idx, tbl in enumerate(tables):
            total_tables += 1
            if not isinstance(tbl, Mapping) or not _is_non_empty_str(tbl.get("table_slug")):
                issues.append(
                    SpiValidationIssue(
                        code="ETL_SCHEMA_INVALID_TABLE_SLUG",
                        path=f"bitable_schema.bases[{base_idx}].tables[{tbl_idx}].table_slug",
                        message="table entry must define a non-empty string 'table_slug'",
                    )
                )

    if total_tables == 0:
        issues.append(
            SpiValidationIssue(
                code="ETL_SCHEMA_EMPTY_TABLES",
                path="bitable_schema.bases",
                message="bitable schema JSON must define at least one table with table_slug",
            )
        )


def validate_etl_domain_pack(
    pack: Any,
    *,
    manifest: Mapping[str, Any] | None = None,
    forbid_legacy_reconcile: bool = False,
) -> SpiValidationResult:
    issues: list[SpiValidationIssue] = []

    if pack is None:
        issues.append(
            SpiValidationIssue(
                code="ETL_PACK_NONE",
                path="$",
                message="ETL domain pack must not be None",
            )
        )
        return SpiValidationResult(ok=False, issues=tuple(issues))

    if not isinstance(pack, EtlDomainPack):
        issues.append(
            SpiValidationIssue(
                code="ETL_PACK_PROTOCOL_MISMATCH",
                path="$",
                message="pack does not satisfy EtlDomainPack protocol",
            )
        )

    domain_id = getattr(pack, "domain_id", None)
    if not isinstance(domain_id, str) or not _DOMAIN_ID_RE.match(domain_id):
        issues.append(
            SpiValidationIssue(
                code="ETL_INVALID_DOMAIN_ID",
                path="domain_id",
                message=f"domain_id must match {_DOMAIN_ID_RE.pattern}",
            )
        )

    bitable_schema = getattr(pack, "bitable_schema", None)
    has_bitable_facet = bitable_schema is not None
    if has_bitable_facet:
        _validate_bitable_schema(bitable_schema, issues)

    manifest_has_slices = (
        isinstance(manifest, Mapping)
        and _is_non_string_sequence(manifest.get("slices"))
        and len(manifest.get("slices")) > 0
    )
    require_lakehouse_slices = has_bitable_facet or manifest_has_slices

    lake_artifacts = getattr(pack, "lake_artifacts", None)
    if lake_artifacts is None:
        if require_lakehouse_slices:
            issues.append(
                SpiValidationIssue(
                    code="ETL_INVALID_LAKE_ARTIFACTS",
                    path="lake_artifacts",
                    message="lake_artifacts must be a non-empty sequence of non-empty strings",
                )
            )
    elif (
        not _is_non_string_sequence(lake_artifacts)
        or (require_lakehouse_slices and len(lake_artifacts) == 0)
        or any(not _is_non_empty_str(item) for item in lake_artifacts)
    ):
        issues.append(
            SpiValidationIssue(
                code="ETL_INVALID_LAKE_ARTIFACTS",
                path="lake_artifacts",
                message=(
                    "lake_artifacts must be a non-empty sequence of non-empty strings"
                    if require_lakehouse_slices
                    else "lake_artifacts must be a sequence of non-empty strings"
                ),
            )
        )
    else:
        for idx, artifact in enumerate(lake_artifacts):
            if not _is_safe_relative_lake_path(artifact):
                issues.append(
                    SpiValidationIssue(
                        code="ETL_UNSAFE_LAKE_ARTIFACT",
                        path=f"lake_artifacts[{idx}]",
                        message=f"lake_artifact {artifact!r} must be a safe relative path without traversal or absolute segments",
                    )
                )

    prewarm_slices = getattr(pack, "prewarm_slices", None)
    if prewarm_slices is None:
        if require_lakehouse_slices:
            issues.append(
                SpiValidationIssue(
                    code="ETL_INVALID_PREWARM_SLICES",
                    path="prewarm_slices",
                    message="prewarm_slices must be a non-empty sequence of non-empty strings",
                )
            )
    elif (
        not _is_non_string_sequence(prewarm_slices)
        or (require_lakehouse_slices and len(prewarm_slices) == 0)
        or any(not _is_non_empty_str(item) for item in prewarm_slices)
    ):
        issues.append(
            SpiValidationIssue(
                code="ETL_INVALID_PREWARM_SLICES",
                path="prewarm_slices",
                message=(
                    "prewarm_slices must be a non-empty sequence of non-empty strings"
                    if require_lakehouse_slices
                    else "prewarm_slices must be a sequence of non-empty strings"
                ),
            )
        )

    for method_name in ("transform_dwd", "build_ads", "render_daily_reports"):
        if not callable(getattr(pack, method_name, None)):
            issues.append(
                SpiValidationIssue(
                    code="ETL_MISSING_METHOD",
                    path=method_name,
                    message=f"pack must implement callable {method_name}",
                )
            )

    if hasattr(pack, "get_binding_registry"):
        get_bindings = getattr(pack, "get_binding_registry", None)
        if not callable(get_bindings):
            issues.append(
                SpiValidationIssue(
                    code="ETL_INVALID_BINDING_REGISTRY_METHOD",
                    path="get_binding_registry",
                    message="get_binding_registry must be callable",
                )
            )
        else:
            try:
                binding_res = get_bindings()
            except Exception as exc:
                issues.append(
                    SpiValidationIssue(
                        code="ETL_BINDING_REGISTRY_CALL_FAILED",
                        path="get_binding_registry",
                        message=f"get_binding_registry() raised {type(exc).__name__}: {exc}",
                    )
                )
            else:
                if not isinstance(binding_res, tuple) or len(binding_res) != 2:
                    issues.append(
                        SpiValidationIssue(
                            code="ETL_INVALID_BINDING_REGISTRY_RETURN",
                            path="get_binding_registry",
                            message="get_binding_registry() must return (FieldBindingRegistry, dict[str, str])",
                        )
                    )
                else:
                    registry, slug_to_id = binding_res
                    if not is_field_binding_registry(registry):
                        issues.append(
                            SpiValidationIssue(
                                code="ETL_INVALID_BINDING_REGISTRY_TYPE",
                                path="get_binding_registry[0]",
                                message="first element must be a FieldBindingRegistry",
                            )
                        )
                    elif len(registry.table_ids) == 0 or any(
                        len(registry.get_table_bindings(tid)) == 0 for tid in registry.table_ids
                    ):
                        issues.append(
                            SpiValidationIssue(
                                code="ETL_EMPTY_BINDING_REGISTRY",
                                path="get_binding_registry[0]",
                                message="FieldBindingRegistry must contain non-empty table bindings",
                            )
                        )

                    if (
                        not isinstance(slug_to_id, dict)
                        or len(slug_to_id) == 0
                        or any(
                            not _is_non_empty_str(k) or not _is_non_empty_str(v)
                            for k, v in slug_to_id.items()
                        )
                    ):
                        issues.append(
                            SpiValidationIssue(
                                code="ETL_INVALID_SLUG_TO_ID",
                                path="get_binding_registry[1]",
                                message="second element must be a non-empty dict[str, str]",
                            )
                        )
                    elif is_field_binding_registry(registry) and not set(slug_to_id.values()).issubset(
                        set(registry.table_ids)
                    ):
                        missing_tids = sorted(set(slug_to_id.values()) - set(registry.table_ids))
                        issues.append(
                            SpiValidationIssue(
                                code="ETL_BINDING_TABLE_ID_MISMATCH",
                                path="get_binding_registry",
                                message=f"slug_to_id references table_ids missing from FieldBindingRegistry: {missing_tids}",
                            )
                        )

    if forbid_legacy_reconcile and hasattr(pack, "run_gate5_reconciliation"):
        issues.append(
            SpiValidationIssue(
                code="ETL_FORBIDDEN_LEGACY_RECONCILE_HOOK",
                path="run_gate5_reconciliation",
                message="run_gate5_reconciliation is forbidden when forbid_legacy_reconcile=True",
            )
        )

    if hasattr(pack, "get_quality_gates"):
        get_gates = getattr(pack, "get_quality_gates", None)
        if not callable(get_gates):
            issues.append(
                SpiValidationIssue(
                    code="ETL_INVALID_QUALITY_GATES_METHOD",
                    path="get_quality_gates",
                    message="get_quality_gates must be callable",
                )
            )
        else:
            try:
                gates_raw = get_gates()
            except Exception as exc:
                issues.append(
                    SpiValidationIssue(
                        code="ETL_QUALITY_GATES_CALL_FAILED",
                        path="get_quality_gates",
                        message=f"get_quality_gates() raised {type(exc).__name__}: {exc}",
                    )
                )
            else:
                if isinstance(gates_raw, (str, bytes, Mapping)) or not isinstance(gates_raw, Iterable):
                    issues.append(
                        SpiValidationIssue(
                            code="ETL_INVALID_QUALITY_GATES_RETURN",
                            path="get_quality_gates",
                            message="get_quality_gates() must return a sequence of QualityGate objects",
                        )
                    )
                else:
                    try:
                        gates_list = list(gates_raw)
                    except Exception as exc:
                        issues.append(
                            SpiValidationIssue(
                                code="ETL_QUALITY_GATES_ITER_FAILED",
                                path="get_quality_gates",
                                message=f"iterating get_quality_gates() raised {type(exc).__name__}: {exc}",
                            )
                        )
                        gates_list = []

                    for idx, gate in enumerate(gates_list):
                        g_path = f"get_quality_gates[{idx}]"
                        gate_name = getattr(gate, "gate_name", None)
                        stage = getattr(gate, "stage", None)
                        severity = getattr(gate, "severity", None)
                        evaluate = getattr(gate, "evaluate", None)

                        if not _is_non_empty_str(gate_name):
                            issues.append(
                                SpiValidationIssue(
                                    code="ETL_INVALID_GATE_NAME",
                                    path=f"{g_path}.gate_name",
                                    message="QualityGate.gate_name must be a non-empty string",
                                )
                            )
                        elif forbid_legacy_reconcile and (
                            gate_name == "gate5_reconciliation" or "reconcil" in gate_name.lower()
                        ):
                            issues.append(
                                SpiValidationIssue(
                                    code="ETL_FORBIDDEN_LEGACY_RECONCILE_GATE",
                                    path=f"{g_path}.gate_name",
                                    message=f"legacy reconciliation gate '{gate_name}' is forbidden when forbid_legacy_reconcile=True",
                                )
                            )

                        if stage not in _VALID_GATE_STAGES:
                            issues.append(
                                SpiValidationIssue(
                                    code="ETL_INVALID_GATE_STAGE",
                                    path=f"{g_path}.stage",
                                    message="QualityGate.stage must be 'pre_transform' or 'post_transform'",
                                )
                            )

                        if severity not in _VALID_GATE_SEVERITIES:
                            issues.append(
                                SpiValidationIssue(
                                    code="ETL_INVALID_GATE_SEVERITY",
                                    path=f"{g_path}.severity",
                                    message="QualityGate.severity must be 'blocking' or 'warning'",
                                )
                            )

                        if not callable(evaluate) or not isinstance(gate, QualityGate):
                            issues.append(
                                SpiValidationIssue(
                                    code="ETL_INVALID_GATE_EVALUATE",
                                    path=f"{g_path}.evaluate",
                                    message="QualityGate must provide callable evaluate(ctx)",
                                )
                            )

    _validate_pack_incremental_specs(pack, issues)

    if manifest is not None:
        if not isinstance(manifest, Mapping):
            issues.append(
                SpiValidationIssue(
                    code="ETL_INVALID_MANIFEST",
                    path="manifest",
                    message="manifest must be a mapping",
                )
            )
        else:
            manifest_domain_id = manifest.get("domainId")
            if not _is_non_empty_str(manifest_domain_id):
                issues.append(
                    SpiValidationIssue(
                        code="ETL_MANIFEST_MISSING_DOMAIN_ID",
                        path="manifest.domainId",
                        message="manifest.domainId must be a non-empty string",
                    )
                )
            elif domain_id != manifest_domain_id:
                issues.append(
                    SpiValidationIssue(
                        code="ETL_MANIFEST_DOMAIN_MISMATCH",
                        path="domain_id",
                        message=(
                            f"pack.domain_id {domain_id!r} does not match "
                            f"manifest['domainId'] {manifest_domain_id!r}"
                        ),
                    )
                )

            declared_slices: set[str] = set()
            if "slices" in manifest and manifest["slices"] is not None:
                manifest_slices_raw = manifest["slices"]
                if not _is_non_string_sequence(manifest_slices_raw):
                    issues.append(
                        SpiValidationIssue(
                            code="ETL_MANIFEST_INVALID_SLICES",
                            path="manifest.slices",
                            message="manifest.slices, when provided, must be a sequence of non-empty strings",
                        )
                    )
                else:
                    for s_idx, item in enumerate(manifest_slices_raw):
                        if not _is_non_empty_str(item):
                            issues.append(
                                SpiValidationIssue(
                                    code="ETL_MANIFEST_INVALID_SLICES",
                                    path=f"manifest.slices[{s_idx}]",
                                    message="manifest.slices entries must be non-empty strings",
                                )
                            )
                        else:
                            declared_slices.add(item)

            if _is_non_string_sequence(prewarm_slices):
                for idx, slice_name in enumerate(prewarm_slices):
                    if _is_non_empty_str(slice_name) and slice_name not in declared_slices:
                        issues.append(
                            SpiValidationIssue(
                                code="ETL_PREWARM_SLICE_UNDECLARED",
                                path=f"prewarm_slices[{idx}]",
                                message=f"prewarm_slices entry {slice_name!r} is not declared in manifest['slices']",
                            )
                        )

            _validate_pack_warmup_tiers(pack, declared_slices, issues)

            if "warmup" in manifest and manifest["warmup"] is not None:
                _validate_manifest_warmup(manifest["warmup"], declared_slices, issues)
    else:
        _validate_pack_warmup_tiers(pack, None, issues)

    return SpiValidationResult(ok=len(issues) == 0, issues=tuple(issues))


def assert_valid_etl_domain_pack(
    pack: Any,
    *,
    manifest: Mapping[str, Any] | None = None,
    forbid_legacy_reconcile: bool = False,
) -> EtlDomainPack:
    result = validate_etl_domain_pack(
        pack,
        manifest=manifest,
        forbid_legacy_reconcile=forbid_legacy_reconcile,
    )
    if not result.ok:
        details = "; ".join(f"[{i.code}] {i.path}: {i.message}" for i in result.issues)
        raise ValueError(f"ETL domain pack failed SPI validation: {details}")
    return pack


__all__ = [
    "SpiValidationIssue",
    "SpiValidationResult",
    "assert_valid_etl_domain_pack",
    "validate_etl_domain_pack",
]
