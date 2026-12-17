from __future__ import annotations

import json
from pathlib import Path
from typing import Any


def build_template_work_items_payload() -> dict[str, Any]:
    """Build deterministic synthetic work_items fixture (20 active + 2 archived)."""
    records: list[dict[str, Any]] = []
    departments = ("DEPT_NORTH", "DEPT_SOUTH")
    categories = ("OPS", "SUPPORT")

    for idx in range(1, 21):
        dept = departments[(idx - 1) % 2]
        category = categories[(idx - 1) % 2]
        status = "OPEN" if idx % 3 != 0 else "CLOSED"
        day = ((idx - 1) % 10) + 1
        biz_date = f"2026-12-{day:02d}"
        metric_value = round(float(idx * 25 + 10.5), 2)
        owner_name = f"Synth Operator {idx:02d}"
        source_id = f"TPL-{idx:03d}"

        records.append({
            "source_id": source_id,
            "is_synthetic": True,
            "fields": {
                "SourceID": source_id,
                "Department": dept,
                "Category": category,
                "Status": status,
                "BizDate": biz_date,
                "MetricValue": metric_value,
                "OwnerName": owner_name,
            },
        })

    for offset, dept in enumerate(departments, start=21):
        source_id = f"TPL-{offset:03d}"
        records.append({
            "source_id": source_id,
            "is_synthetic": True,
            "fields": {
                "SourceID": source_id,
                "Department": dept,
                "Category": "OPS" if offset == 21 else "SUPPORT",
                "Status": "ARCHIVED",
                "BizDate": "2026-12-01",
                "MetricValue": 50.0,
                "OwnerName": f"Synth Operator {offset:02d}",
            },
        })

    return {
        "base_slug": "template_demo_work_items",
        "base_name": "Starter Operations Work Items (Synthetic)",
        "table_slug": "work_items",
        "table_name": "Work Items",
        "is_synthetic": True,
        "record_count": len(records),
        "records": records,
    }


def generate_template_synthetic_fixtures(output_dir: Path) -> Path:
    """Write deterministic synthetic work_items.json fixture to output_dir."""
    target_dir = Path(output_dir)
    target_dir.mkdir(parents=True, exist_ok=True)
    out_file = target_dir / "work_items.json"
    payload = build_template_work_items_payload()
    out_file.write_text(
        json.dumps(payload, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )
    return out_file
