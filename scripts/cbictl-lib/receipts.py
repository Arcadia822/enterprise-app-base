"""Deployment receipt v1 builder and atomic writer for cbictl."""

from __future__ import annotations

import datetime as dt
import os
import re
import secrets
import subprocess
from pathlib import Path
from typing import Any, Iterable

from profile import atomic_write_json, reject_symlinks, resolve_home, utc_now_iso
from redact import redact_mapping

RECEIPT_SCHEMA_VERSION = "app-base.deployment-receipt.v1"
RECEIPT_TYPE = "deployment-receipt-v1"
SHA256_RE = re.compile(r"^sha256:[0-9a-f]{64}$")


def detect_operator() -> str:
    for env_key in ("CBICTL_ACTOR", "GITLAB_USER_LOGIN", "USER", "LOGNAME"):
        val = os.environ.get(env_key, "").strip()
        if val:
            return val
    return "unknown"


def detect_git_sha(repo_root: Path) -> str:
    env_sha = os.environ.get("CI_COMMIT_SHA", "").strip()
    if re.fullmatch(r"[0-9a-fA-F]{7,40}", env_sha):
        return env_sha.lower()
    try:
        proc = subprocess.run(
            ["git", "-C", str(repo_root), "rev-parse", "HEAD"],
            capture_output=True,
            text=True,
            timeout=5,
            check=False,
        )
        if proc.returncode == 0 and proc.stdout.strip():
            return proc.stdout.strip().lower()
    except OSError:
        pass
    return "unknown"


def build_deployment_receipt(
    *,
    env: str,
    namespace: str,
    action: str,
    dry_run: bool,
    reason: str,
    slot: str,
    previous_slot: str | None,
    git_sha: str,
    registry: str,
    images: list[dict[str, Any]],
    rollout_strategy: dict[str, Any],
    pre_checks: list[dict[str, Any]],
    post_checks: list[dict[str, Any]],
    outcome: str,
    db_schema_version: str | None = None,
    pre_migration_backup_id: str | None = None,
    known_secrets: Iterable[str] = (),
    operator: str | None = None,
    extra: dict[str, Any] | None = None,
) -> dict[str, Any]:
    receipt: dict[str, Any] = {
        "schema_version": RECEIPT_SCHEMA_VERSION,
        "receipt_type": RECEIPT_TYPE,
        "timestamp": utc_now_iso(),
        "operator": operator or detect_operator(),
        "env": env,
        "namespace": namespace,
        "action": action,
        "dry_run": dry_run,
        "reason": reason,
        "slot": slot,
        "previous_slot": previous_slot,
        "git_sha": git_sha,
        "registry": registry,
        "images": images,
        "rollout_strategy": rollout_strategy,
        "db_schema_version": db_schema_version,
        "pre_migration_backup_id": pre_migration_backup_id,
        "checks": {
            "pre": pre_checks,
            "post": post_checks,
        },
        "outcome": outcome,
    }
    if extra:
        receipt["details"] = extra
    return redact_mapping(receipt, known_secrets)


def write_deployment_receipt(
    home: Path,
    receipt: dict[str, Any],
    *,
    receipt_out: Path | None = None,
) -> Path:
    """Persist redacted deployment-receipt-v1.json atomically under <home>/receipts/."""
    root = resolve_home(home)
    receipts_dir = root / "receipts"
    now = dt.datetime.now(dt.timezone.utc)
    stamp = now.strftime("%Y%m%dT%H%M%S_%fZ")
    nonce = secrets.token_hex(2)
    env_name = receipt.get("env", "unknown")
    action = receipt.get("action", "deploy")
    filename = f"{stamp}-{nonce}-{env_name}-{action}-deployment-receipt-v1.json"
    target = receipts_dir / filename

    persisted = dict(receipt)
    persisted["receipt_path"] = str(target)

    atomic_write_json(target, persisted, mode=0o600, chmod_parent=True)
    latest_path = receipts_dir / f"latest-{env_name}-deployment-receipt-v1.json"
    atomic_write_json(latest_path, persisted, mode=0o600, chmod_parent=True)
    scope = str((receipt.get("details") or {}).get("scope") or "app")
    if scope in ("app", "status", "etl"):
        scoped_latest = receipts_dir / f"latest-{env_name}-{scope}-deployment-receipt-v1.json"
        atomic_write_json(scoped_latest, persisted, mode=0o600, chmod_parent=True)

    if receipt_out is not None:
        # Reject symlinks BEFORE resolving and never clobber existing parent dir mode (e.g. /tmp).
        out_path = reject_symlinks(receipt_out)
        atomic_write_json(out_path, persisted, mode=0o600, chmod_parent=False)
    return target
