"""PostgreSQL release migration, mandatory pre-migration pg_dump backup, and fail-closed rollback for cbictl.

Runtime API pods run under least-privilege role `app_control_rw` with `CONTROL_PLANE_AUTO_MIGRATE=false`.
All schema migrations and backups MUST execute under privileged credentials (`app-base-db-admin`)
storing custom-format dumps on PVC `app-base-pg-backups` (or local backup directory in CI/tests).
"""

from __future__ import annotations

import datetime as dt
import hashlib
import json
import os
import re
import secrets
import subprocess
import urllib.parse
from pathlib import Path
from typing import Any, Iterable

from k8s import OperationalError, SafetyGuardError, validate_mutation_flags
from profile import atomic_write_json, reject_symlinks, resolve_home, utc_now_iso
from receipts import detect_operator
from redact import extract_known_secrets, redact_mapping, redact_text

DB_ADMIN_SECRET_NAME = "app-base-db-admin"
DB_BACKUP_PVC_NAME = "app-base-pg-backups"
BACKUP_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{2,127}$")
SHA256_HEX_RE = re.compile(r"^[0-9a-f]{64}$")


def load_repo_migrations(repo_root: Path) -> list[dict[str, str]]:
    """Load db/migrations/*.sql in exact lexicographical order matching pg-executor.ts."""
    mig_dir = repo_root / "db" / "migrations"
    if not mig_dir.is_dir():
        raise OperationalError(f"数据库迁移目录不存在: {mig_dir}")
    out: list[dict[str, str]] = []
    for path in sorted(mig_dir.glob("*.sql"), key=lambda p: p.name):
        if not path.is_file() or path.is_symlink():
            continue
        sql = path.read_text(encoding="utf-8")
        checksum = hashlib.sha256(sql.encode("utf-8")).hexdigest()
        out.append(
            {
                "version": path.stem,
                "file_name": path.name,
                "path": str(path),
                "checksum": checksum,
                "sql": sql,
            }
        )
    return out


def _resolve_admin_pg_url(profile: dict[str, Any]) -> str:
    env_vars = profile.get("env_vars") or {}
    for key in (
        "CONTROL_PLANE_ADMIN_PG_URL",
        "PG_ADMIN_URL",
        "DATABASE_ADMIN_URL",
        "CBI_DB_ADMIN_URL",
    ):
        val = str(os.environ.get(key) or env_vars.get(key) or "").strip()
        if val:
            return val
    raise SafetyGuardError(
        f"缺少高权限数据库管理员连接串 (请通过环境变量 CONTROL_PLANE_ADMIN_PG_URL / PG_ADMIN_URL "
        f"或 K3s Secret {DB_ADMIN_SECRET_NAME} 提供; 禁止使用运行态最小权限 app_control_rw 角色执行 DDL)"
    )


def _backups_dir(home: Path, env_name: str, backup_dir: Path | None = None) -> Path:
    if backup_dir is not None:
        bdir = reject_symlinks(backup_dir)
        return bdir / env_name
    env_override = os.environ.get("CBI_PG_BACKUP_DIR", "").strip()
    if env_override:
        bdir = reject_symlinks(Path(env_override))
        return bdir / env_name
    root = resolve_home(home)
    bdir = root / "db-backups" / env_name
    reject_symlinks(bdir)
    return bdir


def parse_pg_url_to_libpq_env(pg_url: str) -> tuple[dict[str, str], str]:
    """Parse a postgres:// URI into discrete libpq env vars (PGHOST/PGPORT/PGUSER/PGPASSWORD/PGDATABASE/PGSSLMODE).

    Returns (libpq_env_overrides, dbname). Avoids both libpq's non-URI PGDATABASE behavior
    and exposing credentials in process argv (`ps`).
    """
    parsed = urllib.parse.urlsplit(pg_url.strip())
    if parsed.scheme not in ("postgres", "postgresql") or not parsed.hostname:
        raise SafetyGuardError("数据库连接串必须为合法的 postgres:// 或 postgresql:// URI")
    dbname = urllib.parse.unquote(parsed.path.lstrip("/")) or "postgres"
    env_out: dict[str, str] = {
        "PGHOST": parsed.hostname,
        "PGPORT": str(parsed.port or 5432),
        "PGDATABASE": dbname,
    }
    if parsed.username is not None:
        env_out["PGUSER"] = urllib.parse.unquote(parsed.username)
    if parsed.password is not None:
        env_out["PGPASSWORD"] = urllib.parse.unquote(parsed.password)
    qs = urllib.parse.parse_qs(parsed.query)
    if qs.get("sslmode"):
        env_out["PGSSLMODE"] = qs["sslmode"][0]
    if qs.get("application_name"):
        env_out["PGAPPNAME"] = qs["application_name"][0]
    return env_out, dbname


def _run_psql(
    pg_url: str,
    sql: str,
    *,
    known_secrets: Iterable[str],
    tuples_only: bool = True,
    timeout: int = 120,
) -> subprocess.CompletedProcess[str]:
    psql_bin = os.environ.get("CBICTL_PSQL_BIN", "psql")
    libpq_env, _ = parse_pg_url_to_libpq_env(pg_url)
    cmd = [psql_bin, "--set", "ON_ERROR_STOP=1", "--no-psqlrc"]
    if tuples_only:
        cmd.extend(["-t", "-A", "-F", "|"])
    child_env = {**os.environ, **libpq_env}
    try:
        proc = subprocess.run(
            cmd,
            input=sql,
            env=child_env,
            capture_output=True,
            text=True,
            timeout=timeout,
            check=False,
        )
    except FileNotFoundError as exc:
        raise OperationalError(f"未找到 psql 可执行文件: {psql_bin}") from exc
    except subprocess.TimeoutExpired as exc:
        raise OperationalError(f"psql 执行超时 ({timeout}s)") from exc

    if proc.returncode != 0:
        err = redact_text(proc.stderr.strip() or proc.stdout.strip(), known_secrets)
        raise OperationalError(f"psql 执行失败 (exit {proc.returncode}): {err}")
    return proc


def _fetch_applied_migrations(pg_url: str, *, known_secrets: Iterable[str]) -> dict[str, str]:
    """Read version -> checksum from control.schema_migrations."""
    query = (
        "SELECT version, checksum FROM control.schema_migrations ORDER BY version ASC;\n"
    )
    proc = _run_psql(pg_url, query, known_secrets=known_secrets, tuples_only=True)
    applied: dict[str, str] = {}
    for line in proc.stdout.splitlines():
        stripped = line.strip()
        if not stripped or "|" not in stripped:
            continue
        ver, _, chk = stripped.partition("|")
        ver = ver.strip()
        chk = chk.strip()
        if ver:
            applied[ver] = chk
    return applied


def _compute_file_sha256(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        while True:
            chunk = fh.read(65536)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest()


def run_db_status(
    *,
    repo_root: Path,
    home: Path,
    profile: dict[str, Any],
    backup_dir: Path | None = None,
) -> dict[str, Any]:
    """Read-only inspection of control.schema_migrations checksums, pending migrations, and backups."""
    env_name = str(profile["env"])
    env_vars = dict(profile.get("env_vars") or {})
    known_secrets = extract_known_secrets(env_vars)
    pg_url = _resolve_admin_pg_url(profile)
    known_secrets.append(pg_url)

    repo_migrations = load_repo_migrations(repo_root)
    applied = _fetch_applied_migrations(pg_url, known_secrets=known_secrets)

    checksum_mismatches: list[dict[str, str]] = []
    pending: list[str] = []
    applied_list: list[str] = []

    for mig in repo_migrations:
        ver = mig["version"]
        if ver in applied:
            applied_list.append(ver)
            if applied[ver] != mig["checksum"]:
                checksum_mismatches.append(
                    {
                        "version": ver,
                        "expected_sha256": applied[ver],
                        "local_sha256": mig["checksum"],
                    }
                )
        else:
            pending.append(ver)

    bdir = _backups_dir(home, env_name, backup_dir)
    backups: list[dict[str, Any]] = []
    if bdir.is_dir():
        for meta_path in sorted(bdir.glob("*.json")):
            if meta_path.name == "latest.json" or meta_path.is_symlink():
                continue
            try:
                m = json.loads(meta_path.read_text(encoding="utf-8"))
                backups.append(
                    {
                        "backup_id": m.get("backup_id"),
                        "created_at": m.get("created_at"),
                        "db_schema_version": m.get("db_schema_version"),
                        "dump_sha256": m.get("dump_sha256"),
                    }
                )
            except (OSError, json.JSONDecodeError):
                pass

    current_schema = applied_list[-1] if applied_list else (sorted(applied.keys())[-1] if applied else None)
    payload = {
        "env": env_name,
        "namespace": profile["namespace"],
        "admin_secret_name": DB_ADMIN_SECRET_NAME,
        "backup_pvc": DB_BACKUP_PVC_NAME,
        "runtime_auto_migrate": False,
        "current_schema_version": current_schema,
        "target_schema_version": repo_migrations[-1]["version"] if repo_migrations else None,
        "applied_count": len(applied_list),
        "pending_count": len(pending),
        "applied_migrations": applied_list,
        "pending_migrations": pending,
        "checksum_verified": len(checksum_mismatches) == 0,
        "checksum_mismatches": checksum_mismatches,
        "backups": backups,
        "ok": len(checksum_mismatches) == 0,
    }
    return redact_mapping(payload, known_secrets)


def run_db_backup(
    *,
    repo_root: Path,
    home: Path,
    profile: dict[str, Any],
    backup_id: str | None = None,
    backup_dir: Path | None = None,
    yes: bool = False,
    dry_run: bool = False,
    reason: str | None = None,
    meta_out: Path | None = None,
) -> dict[str, Any]:
    """Create a mandatory custom-format pg_dump snapshot (--format=custom)."""
    env_name = str(profile["env"])
    is_dry = validate_mutation_flags(
        yes=yes,
        dry_run=dry_run,
        reason=reason,
        action_label=f"cbictl --env {env_name} db backup",
    )
    if meta_out is not None:
        reject_symlinks(meta_out)

    env_vars = dict(profile.get("env_vars") or {})
    known_secrets = extract_known_secrets(env_vars)

    if backup_id:
        clean_id = backup_id.strip()
        if not BACKUP_ID_RE.fullmatch(clean_id):
            raise SafetyGuardError(f"非法 --backup-id: {backup_id!r}")
    else:
        stamp = dt.datetime.now(dt.timezone.utc).strftime("%Y%m%dT%H%M%SZ")
        clean_id = f"pg-{env_name}-{stamp}-{secrets.token_hex(3)}"

    bdir = _backups_dir(home, env_name, backup_dir)
    dump_path = bdir / f"{clean_id}.dump"

    if is_dry:
        return {
            "schema_version": "app-base.db-backup.v1",
            "env": env_name,
            "namespace": profile["namespace"],
            "admin_secret_name": DB_ADMIN_SECRET_NAME,
            "backup_pvc": DB_BACKUP_PVC_NAME,
            "backup_id": clean_id,
            "format": "custom",
            "dry_run": True,
            "executed": False,
            "reason": redact_text((reason or "").strip() or "dry-run preview", known_secrets),
            "planned_command": f"pg_dump --format=custom --no-owner --no-privileges --file={dump_path}",
        }

    pg_url = _resolve_admin_pg_url(profile)
    known_secrets.append(pg_url)
    libpq_env, _ = parse_pg_url_to_libpq_env(pg_url)

    # Query current schema version before dump (best-effort if schema_migrations exists)
    current_schema: str | None = None
    try:
        applied = _fetch_applied_migrations(pg_url, known_secrets=known_secrets)
        if applied:
            current_schema = sorted(applied.keys())[-1]
    except OperationalError:
        current_schema = None

    bdir.mkdir(parents=True, exist_ok=True)
    if backup_dir is None and not os.environ.get("CBI_PG_BACKUP_DIR"):
        try:
            os.chmod(bdir, 0o700)
        except OSError:
            pass
    reject_symlinks(dump_path)

    pg_dump_bin = os.environ.get("CBICTL_PG_DUMP_BIN", "pg_dump")
    cmd = [
        pg_dump_bin,
        "--format=custom",
        "--no-owner",
        "--no-privileges",
        f"--file={dump_path}",
    ]
    child_env = {**os.environ, **libpq_env}
    try:
        proc = subprocess.run(cmd, env=child_env, capture_output=True, text=True, timeout=600, check=False)
    except FileNotFoundError as exc:
        raise OperationalError(f"未找到 pg_dump 可执行文件: {pg_dump_bin}") from exc
    except subprocess.TimeoutExpired as exc:
        raise OperationalError("pg_dump 执行超时 (600s)") from exc

    if proc.returncode != 0:
        dump_path.unlink(missing_ok=True)
        err = redact_text(proc.stderr.strip() or proc.stdout.strip(), known_secrets)
        raise OperationalError(f"pg_dump --format=custom 失败 (exit {proc.returncode}): {err}")

    if not dump_path.is_file() or dump_path.stat().st_size == 0:
        raise OperationalError(f"pg_dump 完成但备份文件为空或缺失: {dump_path}")

    try:
        os.chmod(dump_path, 0o600)
    except OSError:
        pass

    dump_sha256 = _compute_file_sha256(dump_path)
    meta = {
        "schema_version": "app-base.db-backup.v1",
        "backup_id": clean_id,
        "env": env_name,
        "namespace": profile["namespace"],
        "admin_secret_name": DB_ADMIN_SECRET_NAME,
        "backup_pvc": DB_BACKUP_PVC_NAME,
        "format": "custom",
        "dump_path": str(dump_path),
        "dump_bytes": dump_path.stat().st_size,
        "dump_sha256": dump_sha256,
        "db_schema_version": current_schema,
        "created_at": utc_now_iso(),
        "operator": detect_operator(),
        "reason": redact_text((reason or "").strip(), known_secrets),
        "dry_run": False,
        "executed": True,
    }
    atomic_write_json(bdir / f"{clean_id}.json", meta, mode=0o600, chmod_parent=False)
    atomic_write_json(bdir / "latest.json", meta, mode=0o600, chmod_parent=False)
    if meta_out is not None:
        atomic_write_json(reject_symlinks(meta_out), meta, mode=0o600, chmod_parent=False)
    return redact_mapping(meta, known_secrets)


def _load_verified_backup_meta(
    home: Path,
    env_name: str,
    backup_id: str,
    backup_dir: Path | None = None,
) -> dict[str, Any]:
    clean_id = backup_id.strip()
    if not BACKUP_ID_RE.fullmatch(clean_id):
        raise SafetyGuardError(f"非法 --backup-id: {backup_id!r}")
    bdir = _backups_dir(home, env_name, backup_dir)
    meta_path = bdir / f"{clean_id}.json"
    reject_symlinks(meta_path)
    if not meta_path.is_file():
        raise OperationalError(f"未找到指定备份快照元数据: {clean_id} ({meta_path})")
    meta = json.loads(meta_path.read_text(encoding="utf-8"))
    dump_path = Path(str(meta.get("dump_path") or ""))
    reject_symlinks(dump_path)
    if not dump_path.is_file():
        raise OperationalError(f"备份文件不存在: {dump_path}")
    actual_sha = _compute_file_sha256(dump_path)
    expected_sha = str(meta.get("dump_sha256") or "")
    if not expected_sha or actual_sha != expected_sha:
        raise OperationalError(
            f"备份快照 {clean_id} sha256 完整性校验失败: expected={expected_sha}, actual={actual_sha}"
        )
    return meta


def run_db_migrate(
    *,
    repo_root: Path,
    home: Path,
    profile: dict[str, Any],
    existing_backup_id: str | None = None,
    backup_dir: Path | None = None,
    yes: bool = False,
    dry_run: bool = False,
    reason: str | None = None,
    meta_out: Path | None = None,
) -> dict[str, Any]:
    """Execute mandatory pre-migration pg_dump snapshot followed by checksum-verified db/migrations/*.sql."""
    env_name = str(profile["env"])
    is_dry = validate_mutation_flags(
        yes=yes,
        dry_run=dry_run,
        reason=reason,
        action_label=f"cbictl --env {env_name} db migrate",
    )
    if meta_out is not None:
        reject_symlinks(meta_out)

    env_vars = dict(profile.get("env_vars") or {})
    known_secrets = extract_known_secrets(env_vars)
    repo_migrations = load_repo_migrations(repo_root)
    if not repo_migrations:
        raise OperationalError("db/migrations/ 中未发现任何 .sql 迁移脚本")

    if is_dry:
        return {
            "schema_version": "app-base.db-migrate.v1",
            "env": env_name,
            "namespace": profile["namespace"],
            "admin_secret_name": DB_ADMIN_SECRET_NAME,
            "backup_pvc": DB_BACKUP_PVC_NAME,
            "target_schema_version": repo_migrations[-1]["version"],
            "migration_count": len(repo_migrations),
            "pre_migration_backup_required": True,
            "dry_run": True,
            "executed": False,
            "reason": redact_text((reason or "").strip() or "dry-run preview", known_secrets),
            "planned_steps": [
                "1. pg_dump --format=custom pre-migration snapshot (mandatory)",
                "2. verify control.schema_migrations sha256 checksums (fail-closed on drift)",
                f"3. apply pending db/migrations/*.sql up to {repo_migrations[-1]['version']} in single transaction",
            ],
        }

    pg_url = _resolve_admin_pg_url(profile)
    known_secrets.append(pg_url)

    # Step 1: MANDATORY pre-migration pg_dump --format=custom backup (or verify existing backup_id)
    if existing_backup_id:
        backup_meta = _load_verified_backup_meta(home, env_name, existing_backup_id, backup_dir)
        pre_backup_id = str(backup_meta["backup_id"])
    else:
        backup_meta = run_db_backup(
            repo_root=repo_root,
            home=home,
            profile=profile,
            backup_dir=backup_dir,
            yes=True,
            dry_run=False,
            reason=f"pre-migration snapshot: {(reason or '').strip()}",
        )
        pre_backup_id = str(backup_meta["backup_id"])

    # Step 2: Ensure control.schema_migrations exists & verify sha256 checksums of all applied migrations
    bootstrap_sql = (
        "CREATE SCHEMA IF NOT EXISTS control;\n"
        "CREATE TABLE IF NOT EXISTS control.schema_migrations (\n"
        "  version TEXT PRIMARY KEY,\n"
        "  checksum TEXT NOT NULL,\n"
        "  applied_at TIMESTAMPTZ NOT NULL DEFAULT now()\n"
        ");\n"
    )
    _run_psql(pg_url, bootstrap_sql, known_secrets=known_secrets)
    applied_map = _fetch_applied_migrations(pg_url, known_secrets=known_secrets)

    pending: list[dict[str, str]] = []
    skipped: list[str] = []
    for mig in repo_migrations:
        ver = mig["version"]
        if ver in applied_map:
            if applied_map[ver] != mig["checksum"]:
                raise OperationalError(
                    f"control.schema_migrations 校验和漂移 ({ver}): "
                    f"db={applied_map[ver]}, repo={mig['checksum']} — 拒绝继续迁移 (已保留备份 {pre_backup_id})"
                )
            skipped.append(ver)
        else:
            pending.append(mig)

    # Step 3: Apply pending migrations transactionally and record sha256 checksums
    applied_now: list[str] = []
    if pending:
        tx_parts = ["BEGIN;"]
        for mig in pending:
            ver_sql = mig["version"].replace("'", "''")
            chk_sql = mig["checksum"].replace("'", "''")
            tx_parts.append(mig["sql"])
            tx_parts.append(
                f"INSERT INTO control.schema_migrations (version, checksum) "
                f"VALUES ('{ver_sql}', '{chk_sql}') ON CONFLICT (version) DO NOTHING;"
            )
            applied_now.append(mig["version"])
        tx_parts.append("COMMIT;")
        _run_psql(pg_url, "\n".join(tx_parts) + "\n", known_secrets=known_secrets)

    final_version = repo_migrations[-1]["version"]
    result = {
        "schema_version": "app-base.db-migrate.v1",
        "env": env_name,
        "namespace": profile["namespace"],
        "admin_secret_name": DB_ADMIN_SECRET_NAME,
        "backup_pvc": DB_BACKUP_PVC_NAME,
        "pre_migration_backup_id": pre_backup_id,
        "db_schema_version": final_version,
        "applied_migrations": applied_now,
        "skipped_migrations": skipped,
        "checksum_verified": True,
        "timestamp": utc_now_iso(),
        "operator": detect_operator(),
        "reason": redact_text((reason or "").strip(), known_secrets),
        "dry_run": False,
        "executed": True,
    }
    if meta_out is not None:
        atomic_write_json(reject_symlinks(meta_out), result, mode=0o600, chmod_parent=False)
    return redact_mapping(result, known_secrets)


def run_db_rollback(
    *,
    home: Path,
    profile: dict[str, Any],
    backup_id: str | None,
    backup_dir: Path | None = None,
    confirm_data_loss: bool,
    yes: bool,
    dry_run: bool,
    reason: str | None,
) -> dict[str, Any]:
    """Destructive point-in-time pg_restore rollback — fail-closed unless --backup-id + --confirm-data-loss + --yes + --reason."""
    env_name = str(profile["env"])
    if not backup_id or not backup_id.strip():
        raise SafetyGuardError(
            "db rollback 必须显式指定 --backup-id <id> (常规应用回滚请使用 cbictl --env <env> rollback, 绝不破坏兼容 Schema)"
        )

    is_dry = validate_mutation_flags(
        yes=yes,
        dry_run=dry_run,
        reason=reason,
        action_label=f"cbictl --env {env_name} db rollback",
    )

    if not is_dry and not confirm_data_loss:
        raise SafetyGuardError(
            "安全护栏拒绝: db rollback 会用历史 pg_dump 覆盖数据库并导致备份时间点之后的数据丢失; "
            "如确需执行破坏性数据库回滚, 必须同时显式传入 --confirm-data-loss --backup-id <id> --yes --reason \"<审计原因>\""
        )

    env_vars = dict(profile.get("env_vars") or {})
    known_secrets = extract_known_secrets(env_vars)
    backup_meta = _load_verified_backup_meta(home, env_name, backup_id, backup_dir)
    dump_path = Path(str(backup_meta["dump_path"]))

    if is_dry:
        return {
            "schema_version": "app-base.db-rollback.v1",
            "env": env_name,
            "namespace": profile["namespace"],
            "backup_id": backup_meta["backup_id"],
            "target_db_schema_version": backup_meta.get("db_schema_version"),
            "dump_sha256_verified": True,
            "confirm_data_loss_provided": bool(confirm_data_loss),
            "dry_run": True,
            "executed": False,
            "planned_command": f"pg_restore --clean --if-exists --no-owner --single-transaction {dump_path}",
        }

    pg_url = _resolve_admin_pg_url(profile)
    known_secrets.append(pg_url)
    libpq_env, dbname = parse_pg_url_to_libpq_env(pg_url)

    pg_restore_bin = os.environ.get("CBICTL_PG_RESTORE_BIN", "pg_restore")
    # Pass discrete libpq env vars (PGHOST/PGPORT/PGUSER/PGPASSWORD/PGSSLMODE) + non-secret --dbname=<dbname>.
    child_env = {**os.environ, **libpq_env}
    cmd = [
        pg_restore_bin,
        "--clean",
        "--if-exists",
        "--no-owner",
        "--single-transaction",
        f"--dbname={dbname}",
        str(dump_path),
    ]
    try:
        proc = subprocess.run(cmd, env=child_env, capture_output=True, text=True, timeout=600, check=False)
    except FileNotFoundError as exc:
        raise OperationalError(f"未找到 pg_restore 可执行文件: {pg_restore_bin}") from exc
    except subprocess.TimeoutExpired as exc:
        raise OperationalError("pg_restore 执行超时 (600s)") from exc

    if proc.returncode != 0:
        err = redact_text(proc.stderr.strip() or proc.stdout.strip(), known_secrets)
        raise OperationalError(f"pg_restore 失败 (exit {proc.returncode}): {err}")

    restored_schema = backup_meta.get("db_schema_version")
    try:
        applied = _fetch_applied_migrations(pg_url, known_secrets=known_secrets)
        if applied:
            restored_schema = sorted(applied.keys())[-1]
    except OperationalError:
        pass

    result = {
        "schema_version": "app-base.db-rollback.v1",
        "env": env_name,
        "namespace": profile["namespace"],
        "backup_id": backup_meta["backup_id"],
        "dump_sha256": backup_meta["dump_sha256"],
        "restored_db_schema_version": restored_schema,
        "confirm_data_loss": True,
        "timestamp": utc_now_iso(),
        "operator": detect_operator(),
        "reason": redact_text((reason or "").strip(), known_secrets),
        "dry_run": False,
        "executed": True,
    }
    return redact_mapping(result, known_secrets)
