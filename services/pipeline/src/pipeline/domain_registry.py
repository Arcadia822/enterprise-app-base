from __future__ import annotations

import hashlib
import importlib.util
import json
import os
import re
import sys
import tempfile
import types
from collections.abc import Iterator, Mapping
from contextlib import contextmanager
from pathlib import Path

from local_bi_etl_core import EtlDomainPack

REPO_ROOT = Path(__file__).resolve().parents[4]
DEFAULT_DOMAINS_ROOT = REPO_ROOT / "domains"
DOMAIN_ID_RE = re.compile(r"^[a-z][a-z0-9-]{1,31}$")


def _resolve_domains_root(domains_root: Path | None = None) -> Path:
    if domains_root is not None:
        return Path(domains_root).resolve()
    env_dir = os.environ.get("BI_DOMAINS_DIR")
    if env_dir and env_dir.strip():
        return Path(env_dir.strip()).resolve()
    return DEFAULT_DOMAINS_ROOT


def _is_within_root(target: Path, root: Path) -> bool:
    try:
        target.relative_to(root)
        return True
    except ValueError:
        return False


def _discover_domain_entries(
    domains_root: Path | None = None,
) -> list[tuple[str, str, str | None, Path]]:
    """Scan domains/<dir>/domain.manifest.json, failing loud on any malformed manifest."""
    root = _resolve_domains_root(domains_root)
    if not root.is_dir():
        return []

    seen_ids: dict[str, Path] = {}
    entries: list[tuple[str, str, str | None, Path]] = []
    for entry in sorted(root.iterdir(), key=lambda p: p.name):
        if entry.name.startswith(".") or entry.name == "__pycache__":
            continue
        try:
            resolved_entry = entry.resolve(strict=True)
        except OSError:
            continue
        if not resolved_entry.is_dir() or not _is_within_root(resolved_entry, root):
            continue
        manifest_path = resolved_entry / "domain.manifest.json"
        pack_path = resolved_entry / "etl" / "pack.py"
        if not manifest_path.is_file():
            continue
        try:
            manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        except (OSError, UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise ValueError(
                f"Malformed domain.manifest.json at {manifest_path}: {exc}"
            ) from exc
        if not isinstance(manifest, dict):
            raise ValueError(
                f"Malformed domain.manifest.json at {manifest_path}: root must be a JSON object"
            )
        domain_id = manifest.get("domainId")
        if not isinstance(domain_id, str) or not DOMAIN_ID_RE.match(domain_id.strip()):
            raise ValueError(
                f"Malformed domain.manifest.json at {manifest_path}: invalid or missing 'domainId'"
            )
        normalized_id = domain_id.strip()
        if not pack_path.is_file():
            continue
        if normalized_id in seen_ids:
            raise ValueError(
                f"Duplicate domainId {normalized_id!r} declared in both "
                f"{seen_ids[normalized_id]} and {resolved_entry}"
            )
        seen_ids[normalized_id] = resolved_entry
        raw_status = manifest.get("status")
        status = raw_status.strip() if isinstance(raw_status, str) and raw_status.strip() else None
        entries.append((normalized_id, entry.name, status, resolved_entry))
    return entries


def discover_domain_dirs(domains_root: Path | None = None) -> dict[str, Path]:
    """Auto-discover domain directories containing domain.manifest.json and etl/pack.py."""
    entries = _discover_domain_entries(domains_root)
    discovered: dict[str, Path] = {}
    aliases: dict[str, Path] = {}
    for normalized_id, dir_name, _status, resolved_entry in entries:
        discovered[normalized_id] = resolved_entry
        if dir_name != normalized_id and dir_name not in aliases:
            aliases[dir_name] = resolved_entry

    for alias_key, alias_dir in aliases.items():
        if alias_key not in discovered:
            discovered[alias_key] = alias_dir
    return discovered


def resolve_default_domain_id(
    *,
    domains_root: Path | None = None,
    env: Mapping[str, str] | None = None,
) -> str:
    """Resolve default domain ID from BI_ACTIVE_DOMAIN or manifest auto-discovery (no hardcoded domain fallback)."""
    source_env = os.environ if env is None else env
    env_domain = (source_env.get("BI_ACTIVE_DOMAIN") or "").strip()
    if env_domain:
        return env_domain

    entries = _discover_domain_entries(domains_root)
    if not entries:
        raise ValueError(
            "No ETL domain packs discovered under domains/; set BI_ACTIVE_DOMAIN or pass --domain"
        )

    business_entries = [
        (domain_id, dir_name)
        for domain_id, dir_name, status, _path in entries
        if not dir_name.startswith("_") and status != "template"
    ]
    if len(business_entries) == 1:
        return business_entries[0][0]
    if len(business_entries) > 1:
        choices = ", ".join(domain_id for domain_id, _ in business_entries)
        raise ValueError(
            f"Multiple business domains discovered ({choices}); set BI_ACTIVE_DOMAIN or pass --domain explicitly"
        )
    if len(entries) == 1:
        return entries[0][0]
    choices = ", ".join(domain_id for domain_id, _, _, _ in entries)
    raise ValueError(
        f"Multiple domains discovered ({choices}); set BI_ACTIVE_DOMAIN or pass --domain explicitly"
    )


def resolve_domain_pack(
    domain_id: str | None = None,
    *,
    domains_root: Path | None = None,
) -> EtlDomainPack:
    """Resolve the active EtlDomainPack instance via manifest auto-discovery + load_domain_pack_from_dir."""
    normalized = domain_id.strip() if isinstance(domain_id, str) else ""
    if not normalized:
        normalized = resolve_default_domain_id(domains_root=domains_root)
    discovered = discover_domain_dirs(domains_root)
    domain_dir = discovered.get(normalized)
    if domain_dir is None:
        raise ValueError(f"Unsupported BI_ACTIVE_DOMAIN '{normalized}'")
    return load_domain_pack_from_dir(domain_dir)


def materialize_default_source_dir(
    domain_id: str,
    target_dir: Path,
    *,
    domains_root: Path | None = None,
) -> Path:
    """Materialize pure-synthetic local source fixtures for domain_id into target_dir."""
    dest = Path(target_dir)
    pack = resolve_domain_pack(domain_id, domains_root=domains_root)
    materializer = getattr(pack, "materialize_synthetic_sources", None)
    if callable(materializer):
        return Path(materializer(dest))
    raise ValueError(f"Domain pack {domain_id!r} does not support synthetic source materialization")


@contextmanager
def synthetic_source_dir(
    domain_id: str,
    *,
    domains_root: Path | None = None,
) -> Iterator[Path]:
    """Context manager yielding a temporary directory populated with pure-synthetic domain sources."""
    pack = resolve_domain_pack(domain_id, domains_root=domains_root)
    safe_prefix = re.sub(r"[^a-z0-9-]", "_", pack.domain_id.lower())[:32] or "domain"
    with tempfile.TemporaryDirectory(prefix=f"bi-synth-{safe_prefix}-") as tmp_dir:
        yield materialize_default_source_dir(domain_id, Path(tmp_dir), domains_root=domains_root)


def load_domain_pack_from_dir(domain_dir: Path) -> EtlDomainPack:
    """Dynamically load <domain_dir>/etl/pack.py without requiring domains/* package registration."""
    resolved_dir = Path(domain_dir).resolve()
    etl_dir = resolved_dir / "etl"
    pack_path = etl_dir / "pack.py"
    if not pack_path.is_file():
        raise FileNotFoundError(f"Domain ETL pack not found: {pack_path}")

    digest = hashlib.sha256(str(resolved_dir).encode("utf-8")).hexdigest()[:12]
    root_pkg_name = f"_bi_dynamic_domain_{digest}"
    etl_pkg_name = f"{root_pkg_name}.etl"
    pack_mod_name = f"{etl_pkg_name}.pack"

    if root_pkg_name not in sys.modules:
        root_pkg = types.ModuleType(root_pkg_name)
        setattr(root_pkg, "__path__", [str(resolved_dir)])
        root_pkg.__package__ = root_pkg_name
        sys.modules[root_pkg_name] = root_pkg

    if etl_pkg_name not in sys.modules:
        etl_pkg = types.ModuleType(etl_pkg_name)
        setattr(etl_pkg, "__path__", [str(etl_dir)])
        etl_pkg.__package__ = etl_pkg_name
        sys.modules[etl_pkg_name] = etl_pkg

    spec = importlib.util.spec_from_file_location(pack_mod_name, pack_path)
    if spec is None or spec.loader is None:
        raise ImportError(f"Unable to create module spec for {pack_path}")

    module = importlib.util.module_from_spec(spec)
    module.__package__ = etl_pkg_name
    sys.modules[pack_mod_name] = module
    try:
        spec.loader.exec_module(module)
    except Exception:
        sys.modules.pop(pack_mod_name, None)
        raise

    for attr_name in dir(module):
        candidate = getattr(module, attr_name)
        if not isinstance(candidate, type):
            continue
        if candidate.__module__ != module.__name__:
            continue
        if (
            hasattr(candidate, "domain_id")
            and hasattr(candidate, "transform_dwd")
            and hasattr(candidate, "build_ads")
            and hasattr(candidate, "render_daily_reports")
        ):
            instance = candidate()
            if isinstance(instance, EtlDomainPack):
                return instance

    raise ValueError(f"No EtlDomainPack class found in {pack_path}")


__all__ = [
    "discover_domain_dirs",
    "load_domain_pack_from_dir",
    "materialize_default_source_dir",
    "resolve_default_domain_id",
    "resolve_domain_pack",
    "synthetic_source_dir",
]
