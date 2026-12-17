from __future__ import annotations

import json
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Mapping, Sequence

from .unpacker import FieldUnpacker


class SchemaContractError(RuntimeError):
    """Raised when a CRITICAL field binding is missing, invalid, or incompatible."""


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
                    "duplicate_field_names": {k: list(v) for k, v in rep.duplicate_field_names.items()},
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


def _require_non_empty_str(value: Any, label: str) -> str:
    if not isinstance(value, str) or not value.strip():
        raise SchemaContractError(f"Invalid FieldBinding: '{label}' must be a non-empty string")
    return value.strip()


class FieldBindingRegistry:
    """Validate live Bitable field metadata against immutable field_id contracts."""

    def __init__(self, bindings: Sequence[FieldBinding]) -> None:
        if isinstance(bindings, (str, bytes)) or not isinstance(bindings, Sequence):
            try:
                items = list(bindings)
            except TypeError as exc:
                raise SchemaContractError("bindings must be a non-empty sequence of FieldBinding") from exc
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
                raise SchemaContractError(f"Invalid binding entry type: {type(item).__name__}")

            table_id = _require_non_empty_str(item.table_id, "table_id")
            field_id = _require_non_empty_str(item.field_id, "field_id")
            _require_non_empty_str(item.field_name, "field_name")
            canonical_column = _require_non_empty_str(item.canonical_column, "canonical_column")

            if item.etl_contract not in ("CRITICAL", "OPTIONAL"):
                raise SchemaContractError(
                    f"Invalid etl_contract={item.etl_contract!r} for {table_id}.{field_id}"
                )

            if type(item.field_type) is not int or item.field_type not in FieldUnpacker.SUPPORTED_TYPES:
                raise SchemaContractError(
                    f"Unsupported field_type={item.field_type!r} for {table_id}.{field_id}"
                )

            if not isinstance(item.compatible_field_types, (tuple, list)):
                raise SchemaContractError(
                    f"compatible_field_types must be a tuple/list for {table_id}.{field_id}"
                )
            for compat_type in item.compatible_field_types:
                if type(compat_type) is not int or compat_type not in FieldUnpacker.SUPPORTED_TYPES:
                    raise SchemaContractError(
                        f"Unsupported compatible_field_type={compat_type!r} for {table_id}.{field_id}"
                    )

            field_key = (table_id, field_id)
            if field_key in seen_field_ids:
                raise SchemaContractError(f"Duplicate field_id binding: {table_id}.{field_id}")
            seen_field_ids.add(field_key)

            col_key = (table_id, canonical_column)
            if col_key in seen_canonical_cols:
                raise SchemaContractError(f"Duplicate canonical_column binding: {table_id}.{canonical_column}")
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
            raise SchemaContractError(f"Invalid bindings JSON in {file_path}: {type(exc).__name__}") from exc

        if not isinstance(payload, dict):
            raise SchemaContractError(f"Bindings file root must be a JSON object: {file_path}")

        if app_token_override is not None:
            if not isinstance(app_token_override, str) or not app_token_override.strip():
                raise SchemaContractError("app_token_override must be a non-empty string when provided")
            resolved_override: str | None = app_token_override.strip()
        else:
            resolved_override = None

        raw_bindings = payload.get("bindings")
        if not isinstance(raw_bindings, list) or not raw_bindings:
            raise SchemaContractError(f"Bindings file must contain non-empty 'bindings' list: {file_path}")

        parsed_bindings: list[FieldBinding] = []
        for idx, entry in enumerate(raw_bindings):
            if not isinstance(entry, dict):
                raise SchemaContractError(f"Malformed binding entry at index {idx}: expected object")
            compat_raw = entry.get("compatible_field_types") or ()
            if not isinstance(compat_raw, (list, tuple)):
                raise SchemaContractError(f"Malformed compatible_field_types at index {idx}")
            for c_val in compat_raw:
                if type(c_val) is not int:
                    raise SchemaContractError(f"Non-integer compatible_field_types entry at index {idx}")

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
                    app_token=resolved_override if resolved_override is not None else raw_app_token.strip(),
                    compatible_field_types=tuple(compat_raw),
                )
            )

        registry = cls(parsed_bindings)
        slug_to_id = registry.table_slug_to_id

        bases = payload.get("bases")
        if bases is not None:
            if not isinstance(bases, list):
                raise SchemaContractError("Malformed 'bases' section in bindings JSON: expected list")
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
                raise SchemaContractError(f"Malformed live field metadata entry in {table_id}: expected dict")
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
                    msg = f"optional_field_type_drift:{contract.field_id}:{contract.field_type}->{raw_type!r}"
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
                        msg = f"optional_field_type_drift:{contract.field_id}:{contract.field_type}->{raw_type}"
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
                    msg = f"field_type_compatible_drift:{contract.field_id}:{contract.field_type}->{raw_type}"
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
                    msg = f"field_name_changed:{contract.field_id}:{contract.field_name}->{live_name}"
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
                msg = f"duplicate_live_field_name:{contract.field_id}:{live_name}:unbound={','.join(unbound_fids)}"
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
            raise SchemaContractError(f"Expected list of records for projection in {table_id}")

        contracts = self._by_table[table_id]
        projected_list: list[dict[str, Any]] = []

        for rec in records:
            if not isinstance(rec, dict):
                raise SchemaContractError(f"Expected dict record during projection in {table_id}")
            raw_fields = rec.get("fields")
            if raw_fields is not None and not isinstance(raw_fields, Mapping):
                raise SchemaContractError(f"Record 'fields' must be a mapping in {table_id}")
            source_fields: Mapping[str, Any] = raw_fields if isinstance(raw_fields, Mapping) else rec

            projected_fields: dict[str, Any] = {}
            canonical_fields: dict[str, Any] = {}

            for contract in contracts:
                if contract.field_id not in report.resolved_columns:
                    continue

                live_name = report.live_field_names.get(contract.field_id)
                if live_name and live_name in report.duplicate_field_names:
                    # Prefer field_id-keyed payloads when live field_name is duplicated among unbound columns;
                    # otherwise fall back deterministically to live_name returned by Feishu records/search.
                    if contract.field_id in source_fields:
                        raw_val = source_fields[contract.field_id]
                    elif live_name in source_fields:
                        raw_val = source_fields[live_name]
                    else:
                        continue
                elif live_name and live_name != contract.field_name:
                    # Do not fall back to the stale contract.field_name once renamed:
                    # another live column may reuse the old name.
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

                effective_type = report.live_field_types.get(contract.field_id, contract.field_type)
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
