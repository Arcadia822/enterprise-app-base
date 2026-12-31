from __future__ import annotations

import os
from dataclasses import replace
from pathlib import Path
from typing import Mapping

from local_bi_etl_core.runtime_kit import FieldBinding, FieldBindingRegistry, SchemaContractError

ETL_DIR = Path(__file__).resolve().parent
DEFAULT_TEMPLATE_SCHEMA_PATH = ETL_DIR / "schema.json"
DEFAULT_TEMPLATE_BINDINGS_PATH = ETL_DIR / "field-bindings.json"

TEMPLATE_TABLE_SLUGS: tuple[str, ...] = ("work_items",)


def load_template_bindings(
    *,
    bindings_path: Path | str | None = None,
    app_token: str | None = None,
    env: Mapping[str, str] | None = None,
) -> tuple[FieldBindingRegistry, dict[str, str], str]:
    """Load template starter field bindings with explicit -> env -> built-in precedence."""
    env_map = os.environ if env is None else env

    if bindings_path is not None:
        if isinstance(bindings_path, str) and not bindings_path.strip():
            raise SchemaContractError("bindings_path must be a non-empty path when provided")
        resolved_bindings_path = Path(bindings_path)
    else:
        env_bindings_path = str(env_map.get("BITABLE_BINDINGS_PATH") or "").strip()
        resolved_bindings_path = (
            Path(env_bindings_path) if env_bindings_path else DEFAULT_TEMPLATE_BINDINGS_PATH
        )

    if app_token is not None:
        if not isinstance(app_token, str) or not app_token.strip():
            raise SchemaContractError("app_token must be a non-empty string when provided")
        app_token_override: str | None = app_token.strip()
    else:
        env_app_token = str(env_map.get("BITABLE_APP_TOKEN") or "").strip()
        app_token_override = env_app_token if env_app_token else None

    base_registry, slug_to_id = FieldBindingRegistry.from_json_file(
        resolved_bindings_path,
        app_token_override=app_token_override,
    )

    missing_slugs = [slug for slug in TEMPLATE_TABLE_SLUGS if slug not in slug_to_id]
    if missing_slugs:
        raise SchemaContractError(
            f"Template bindings missing required tables: {', '.join(missing_slugs)}"
        )

    id_to_slug = {table_id: slug for slug, table_id in slug_to_id.items()}
    enriched_bindings: list[FieldBinding] = []
    for table_id in base_registry.table_ids:
        for binding in base_registry.get_table_bindings(table_id):
            table_slug = binding.table_slug or id_to_slug.get(table_id, "")
            enriched_bindings.append(replace(binding, table_slug=table_slug))

    registry = FieldBindingRegistry(enriched_bindings)
    registered_table_ids = set(registry.table_ids)
    empty_slugs = [
        slug for slug in TEMPLATE_TABLE_SLUGS if slug_to_id[slug] not in registered_table_ids
    ]
    if empty_slugs:
        raise SchemaContractError(
            f"Template bindings missing field contracts for tables: {', '.join(empty_slugs)}"
        )

    if app_token_override is not None:
        effective_app_token = app_token_override
    else:
        tokens = {
            b.app_token.strip()
            for tid in registry.table_ids
            for b in registry.get_table_bindings(tid)
            if b.app_token.strip()
        }
        if not tokens:
            raise SchemaContractError(
                "Missing app_token in template bindings JSON and BITABLE_APP_TOKEN"
            )
        if len(tokens) > 1:
            raise SchemaContractError(
                f"Conflicting app_token values in template bindings: {sorted(tokens)}"
            )
        effective_app_token = next(iter(tokens))

    return registry, dict(slug_to_id), effective_app_token
