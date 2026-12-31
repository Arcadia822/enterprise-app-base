"""Optional CLI plugin for `org-reconcile` (delegating to platform-core org-sync CLI)."""

from __future__ import annotations

import argparse
import json
import os
import subprocess
from collections.abc import Callable
from pathlib import Path
from typing import Any, Mapping

REPO_ROOT = Path(__file__).resolve().parents[5]
ORG_SYNC_CLI_PATH = REPO_ROOT / "packages/platform-core/src/org-sync/cli.ts"

OrgSyncRunner = Callable[[list[str]], subprocess.CompletedProcess[str]]


def default_org_snapshot_path(lake_root: Path) -> Path:
    """Return the default platform org directory snapshot path under a lake root."""
    return lake_root / "_platform" / "org-directory.json"


def default_control_plane_state_path(lake_root: Path) -> Path:
    """Return the default unified control-plane state path under a lake root."""
    return lake_root / "_platform" / "control-plane-state.json"


def validate_org_snapshot(snapshot_path: Path) -> tuple[bool, dict[str, Any]]:
    """Validate an existing org-directory JSON snapshot (schemaVersion == 1)."""
    if not snapshot_path.is_file():
        return False, {"error": f"Org snapshot not found: {snapshot_path}"}

    try:
        raw = snapshot_path.read_text(encoding="utf-8")
    except (OSError, UnicodeDecodeError) as exc:
        return False, {"error": f"Failed to read org snapshot {snapshot_path}: {exc}"}

    try:
        data = json.loads(raw)
    except json.JSONDecodeError as exc:
        return False, {"error": f"Malformed org snapshot JSON in {snapshot_path}: {exc}"}

    if not isinstance(data, dict):
        return False, {
            "error": f"Invalid org snapshot in {snapshot_path}: root must be a JSON object"
        }

    schema_version = data.get("schemaVersion")
    if type(schema_version) is not int or schema_version != 1:
        return False, {"error": f"Unsupported org snapshot schemaVersion: {schema_version!r}"}

    provider_id = data.get("providerId")
    if not isinstance(provider_id, str) or not provider_id.strip():
        return False, {"error": "Invalid org snapshot: missing non-empty providerId"}

    generated_at = data.get("generatedAt")
    if not isinstance(generated_at, str) or not generated_at.strip():
        return False, {"error": "Invalid org snapshot: missing non-empty generatedAt"}

    departments = data.get("departments")
    if not isinstance(departments, list):
        return False, {"error": "Invalid org snapshot: departments must be a list"}

    users = data.get("users")
    if not isinstance(users, list):
        return False, {"error": "Invalid org snapshot: users must be a list"}

    return True, {
        "snapshot_path": str(snapshot_path),
        "schema_version": 1,
        "provider_id": provider_id,
        "generated_at": generated_at,
        "department_count": len(departments),
        "user_count": len(users),
    }


def run_org_reconciliation(
    *,
    provider: str,
    snapshot_path: Path,
    control_plane_state_path: Path | None = None,
    dry_run: bool = False,
    force_circuit_override: bool = False,
    max_deactivation_ratio: float | None = None,
    min_baseline: int | None = None,
    runner: OrgSyncRunner | None = None,
    cli_path: Path | None = None,
) -> tuple[bool, dict[str, Any]]:
    """Invoke the platform-core org-sync CLI reconciler and parse its JSON output."""
    target_cli = cli_path or ORG_SYNC_CLI_PATH
    cmd: list[str] = [
        "bun",
        str(target_cli),
        "reconcile",
        "--provider",
        provider,
        "--out",
        str(snapshot_path),
    ]
    cp_driver = (os.environ.get("CONTROL_PLANE_DRIVER") or "memory").strip().lower() or "memory"
    if cp_driver not in ("memory", "file", "postgres"):
        return False, {
            "error": (
                f"Unsupported CONTROL_PLANE_DRIVER {cp_driver!r}; "
                "expected 'memory', 'file', or 'postgres'"
            )
        }
    effective_cp_state_path = control_plane_state_path
    if effective_cp_state_path is None and cp_driver != "postgres":
        cp_state_env = (os.environ.get("CONTROL_PLANE_STATE_PATH") or "").strip()
        if cp_state_env:
            effective_cp_state_path = Path(cp_state_env).resolve()
        elif snapshot_path.parent.name == "_platform":
            effective_cp_state_path = snapshot_path.parent / "control-plane-state.json"
    if cp_driver != "postgres" and effective_cp_state_path is not None:
        cmd.extend(["--control-plane-state", str(effective_cp_state_path)])
    if dry_run:
        cmd.append("--dry-run")
    if force_circuit_override:
        cmd.append("--force-circuit-override")
    if max_deactivation_ratio is not None:
        cmd.extend(["--max-deactivation-ratio", str(max_deactivation_ratio)])
    if min_baseline is not None:
        cmd.extend(["--min-baseline", str(min_baseline)])

    exec_fn = runner or (
        lambda argv: subprocess.run(argv, cwd=str(REPO_ROOT), capture_output=True, text=True)
    )
    try:
        proc = exec_fn(cmd)
    except OSError as exc:
        return False, {"error": f"Failed to run org-sync CLI: {exc}"}

    raw_stdout = (proc.stdout or "").strip()
    raw_stderr = (proc.stderr or "").strip()
    if not raw_stdout:
        return False, {
            "error": raw_stderr or f"org-sync CLI exited with code {proc.returncode} and no output",
            "returncode": proc.returncode,
        }

    try:
        parsed = json.loads(raw_stdout)
    except json.JSONDecodeError as exc:
        return False, {
            "error": raw_stderr
            or f"org-sync CLI emitted invalid JSON (exit {proc.returncode}): {exc}",
            "returncode": proc.returncode,
        }

    if not isinstance(parsed, dict):
        return False, {
            "error": f"org-sync CLI emitted unexpected JSON payload (exit {proc.returncode})",
            "returncode": proc.returncode,
        }

    payload = dict(parsed)
    ok = (proc.returncode == 0) and (payload.get("ok") is True if "ok" in payload else True)
    if not ok and "error" not in payload and raw_stderr:
        payload["stderr"] = raw_stderr
    return ok, payload


def extract_reconcile_report(payload: dict[str, Any]) -> dict[str, Any] | None:
    nested = payload.get("report")
    if isinstance(nested, dict):
        return nested
    if any(k in payload for k in ("circuitBreaker", "providerId", "applied")):
        return payload
    return None


def extract_reconcile_error(
    payload: dict[str, Any],
    report_obj: dict[str, Any] | None,
) -> str:
    if isinstance(payload.get("error"), str) and payload["error"]:
        return payload["error"]
    if isinstance(report_obj, dict):
        cb = report_obj.get("circuitBreaker")
        if isinstance(cb, dict) and cb.get("tripped"):
            return str(cb.get("reason") or "Org reconciliation circuit breaker tripped")
    if isinstance(payload.get("stderr"), str) and payload["stderr"]:
        return payload["stderr"]
    return "Org reconciliation failed"


class OrgReconcilePlugin:
    plugin_id = "org-reconcile"
    commands = ("org-reconcile",)

    def register_subparsers(
        self,
        subparsers: Any,
        helpers: Mapping[str, Any],
    ) -> None:
        del helpers
        p_org = subparsers.add_parser(
            "org-reconcile",
            help="执行每日跑批前组织目录全量对账并可选落盘快照",
        )
        p_org.add_argument("--domain", dest="sub_domain", default=None, help="目标业务域 ID")
        p_org.add_argument("--lake-root", dest="sub_lake_root", default=None, help="湖仓根目录")
        p_org.add_argument(
            "--provider",
            default=os.environ.get("AUTH_PROVIDER", "mock"),
            help="组织目录同步提供方（mock 或 feishu）",
        )
        p_org.add_argument(
            "--snapshot-path",
            default=None,
            help="组织目录快照路径（默认 <lake-root>/_platform/org-directory.json）",
        )
        p_org.add_argument(
            "--dry-run",
            action="store_true",
            help="仅演练对账与熔断校验，不向磁盘写入任何文件",
        )
        p_org.add_argument(
            "--force-circuit-override",
            action="store_true",
            help="强制覆盖批量离职熔断保护",
        )
        p_org.add_argument(
            "--max-deactivation-ratio",
            type=float,
            default=None,
            help="批量离职熔断比例阈值",
        )
        p_org.add_argument(
            "--min-baseline",
            type=int,
            default=None,
            help="触发熔断校验的最小基线人数",
        )

    def handle(
        self,
        command: str,
        args: argparse.Namespace,
        ctx: Mapping[str, Any],
    ) -> int | None:
        if command != "org-reconcile":
            return None
        lake_root: Path = ctx["lake_root"]
        print_json = ctx["print_json"]
        org_sync_runner = ctx.get("org_sync_runner")

        snapshot_path = (
            Path(args.snapshot_path).resolve()
            if args.snapshot_path
            else default_org_snapshot_path(lake_root)
        )
        ok, payload = run_org_reconciliation(
            provider=args.provider,
            snapshot_path=snapshot_path,
            dry_run=bool(args.dry_run),
            force_circuit_override=bool(args.force_circuit_override),
            max_deactivation_ratio=args.max_deactivation_ratio,
            min_baseline=args.min_baseline,
            runner=org_sync_runner,
        )
        report_obj = extract_reconcile_report(payload)
        out: dict[str, Any] = {
            "ok": ok,
            "command": "org-reconcile",
            "provider": args.provider,
            "snapshot_path": str(snapshot_path),
            "dry_run": bool(args.dry_run),
        }
        if report_obj is not None:
            out["report"] = report_obj
        if not ok:
            out["error"] = extract_reconcile_error(payload, report_obj)
        print_json(out)
        return 0 if ok else 1


__all__ = [
    "ORG_SYNC_CLI_PATH",
    "OrgReconcilePlugin",
    "OrgSyncRunner",
    "default_control_plane_state_path",
    "default_org_snapshot_path",
    "extract_reconcile_error",
    "extract_reconcile_report",
    "run_org_reconciliation",
    "validate_org_snapshot",
]
