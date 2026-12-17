from __future__ import annotations

import json
from dataclasses import dataclass
from pathlib import Path
from typing import Any


@dataclass(frozen=True)
class BootstrapDryRunSummary:
    base_count: int
    table_count: int
    field_count: int
    record_count: int


class BitableBootstrapper:
    """Schema-driven validator and initializer for Feishu Bitable sandboxes."""

    @staticmethod
    def dry_run_validate(schema_path: Path, json_data_dir: Path) -> BootstrapDryRunSummary:
        schema = json.loads(schema_path.read_text(encoding="utf-8"))
        bases = schema.get("bases") or []
        if not bases:
            raise ValueError("Schema contains no bases")

        table_count = 0
        field_count = 0
        record_count = 0

        for base in bases:
            base_slug = base["base_slug"]
            tables = base.get("tables") or []
            for table in sorted(tables, key=lambda t: t.get("create_order", 0)):
                table_count += 1
                fields = table.get("fields") or []
                field_count += len(fields)
                table_slug = table["table_slug"]
                data_file = json_data_dir / base_slug / f"{table_slug}.json"
                payload: dict[str, Any] = json.loads(data_file.read_text(encoding="utf-8"))
                record_count += len(payload.get("records") or [])

        return BootstrapDryRunSummary(
            base_count=len(bases),
            table_count=table_count,
            field_count=field_count,
            record_count=record_count,
        )
