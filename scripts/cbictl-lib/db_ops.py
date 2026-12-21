"""PostgreSQL release migration, mandatory pre-migration pg_dump backup, and fail-closed rollback for cbictl.

Runtime API pods run under least-privilege role `app_control_rw` with `CONTROL_PLANE_AUTO_MIGRATE=false`.
All schema migrations (db/migrations/*.sql + db/domain-migrations/*.sql) and backups MUST execute under
privileged credentials (`app-base-db-admin`) storing custom-format dumps on PVC `app-base-pg-backups`
(or local backup directory in CI/tests).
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

from k8s import OperationalError, SafetyGuardError, kubectl_base_args, run_kubectl_json, validate_mutation_flags
from profile import atomic_write_json, reject_symlinks, resolve_home, utc_now_iso
from receipts import detect_operator
from redact import extract_known_secrets, extract_url_secret_components, redact_mapping, redact_text

DB_ADMIN_SECRET_NAME = "app-base-db-admin"
DB_BACKUP_PVC_NAME = "app-base-pg-backups"
BACKUP_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{2,127}$")
SHA256_HEX_RE = re.compile(r"^[0-9a-f]{64}$")
POD_NAME_RE = re.compile(r"^[a-z0-9]([-a-z0-9.]*[a-z0-9])?$")
DOMAIN_MIGRATION_VERSION_PREFIX = "domain:"

_IN_CLUSTER_PSQL_SH = (
    'IFS= read -r PGPASSWORD || true; export PGPASSWORD; '
    'h="$1"; p="$2"; u="$3"; d="$4"; s="$5"; shift 5; '
    '[ -n "$s" ] && export PGSSLMODE="$s"; '
    'if [ -n "$u" ]; then '
    'exec psql --set ON_ERROR_STOP=1 --no-psqlrc -h "$h" -p "$p" -U "$u" -d "$d" "$@"; '
    'else '
    'exec psql --set ON_ERROR_STOP=1 --no-psqlrc -h "$h" -p "$p" -d "$d" "$@"; '
    'fi'
)

_IN_CLUSTER_PG_DUMP_SH = (
    'IFS= read -r PGPASSWORD || true; export PGPASSWORD; '
    'h="$1"; p="$2"; u="$3"; d="$4"; s="$5"; '
    '[ -n "$s" ] && export PGSSLMODE="$s"; '
    'if [ -n "$u" ]; then '
    'exec pg_dump --format=custom --no-owner --no-privileges -h "$h" -p "$p" -U "$u" -d "$d"; '
    'else '
    'exec pg_dump --format=custom --no-owner --no-privileges -h "$h" -p "$p" -d "$d"; '
    'fi'
)

_IN_CLUSTER_PG_RESTORE_SH = (
    'IFS= read -r PGPASSWORD || true; export PGPASSWORD; '
    'h="$1"; p="$2"; u="$3"; d="$4"; s="$5"; '
    '[ -n "$s" ] && export PGSSLMODE="$s"; '
    'if [ -n "$u" ]; then '
    'exec pg_restore --clean --if-exists --no-owner --single-transaction -h "$h" -p "$p" -U "$u" -d "$d"; '
    'else '
    'exec pg_restore --clean --if-exists --no-owner --single-transaction -h "$h" -p "$p" -d "$d"; '
    'fi'
)


def load_repo_migrations(repo_root: Path) -> list[dict[str, str]]:
    """Load db/migrations/*.sql followed by db/domain-migrations/*.sql in deterministic order."""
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
                "scope": "control",
                "version": path.stem,
                "file_name": path.name,
                "path": str(path),
                "checksum": checksum,
                "sql": sql,
            }
        )

    domain_mig_dir = repo_root / "db" / "domain-migrations"
    if domain_mig_dir.is_dir():
        for path in sorted(domain_mig_dir.glob("*.sql"), key=lambda p: p.name):
            if not path.is_file() or path.is_symlink():
                continue
            sql = path.read_text(encoding="utf-8")
            checksum = hashlib.sha256(sql.encode("utf-8")).hexdigest()
            out.append(
                {
                    "scope": "domain",
                    "version": f"{DOMAIN_MIGRATION_VERSION_PREFIX}{path.stem}",
                    "file_name": path.name,
                    "path": str(path),
                    "checksum": checksum,
                    "sql": sql,
                }
            )
    return out


def _latest_version_by_scope(migrations: list[dict[str, str]], scope: str) -> str | None:
    scoped = [m["version"] for m in migrations if m.get("scope") == scope]
    return scoped[-1] if scoped else None


def _latest_applied_by_scope(applied_versions: list[str], scope: str) -> str | None:
    if scope == "domain":
        scoped = [v for v in applied_versions if v.startswith(DOMAIN_MIGRATION_VERSION_PREFIX)]
    else:
        scoped = [v for v in applied_versions if not v.startswith(DOMAIN_MIGRATION_VERSION_PREFIX)]
    return scoped[-1] if scoped else None


def _resolve_admin_pg_url(profile: dict[str, Any]) -> str:
    env_vars = profile.get("env_vars") or {}
    for key in (
        "CONTROL_PLANE_ADMIN_PG_URL",
        "MIGRATION_DATABASE_URL",
        "PG_ADMIN_URL",
        "DATABASE_ADMIN_URL",
        "CBI_DB_ADMIN_URL",
    ):
        val = str(os.environ.get(key) or env_vars.get(key) or "").strip()
        if val:
            return val
    raise SafetyGuardError(
        f"缺少高权限数据库管理员连接串 (请通过环境变量 CONTROL_PLANE_ADMIN_PG_URL / MIGRATION_DATABASE_URL / PG_ADMIN_URL "
        f"或 K3s Secret {DB_ADMIN_SECRET_NAME} 提供; 禁止使用运行态最小权限 app_control_rw 角色执行 DDL)"
    )


def _register_pg_url_secrets(pg_url: str, known_secrets: list[str]) -> None:
    known_secrets.append(pg_url)
    known_secrets.extend(extract_url_secret_components(pg_url, include_username=False))
    try:
        libpq_env, _ = parse_pg_url_to_libpq_env(pg_url)
        pw = libpq_env.get("PGPASSWORD")
        if pw:
            known_secrets.append(pw)
    except SafetyGuardError:
        pass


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
    for k, v in env_out.items():
        if any(bad in v for bad in ("\n", "\r", "\x00")):
            raise SafetyGuardError(f"数据库连接串参数 {k} 包含非法换行或空字节")
    return env_out, dbname


def _is_cluster_ip_pg_host(host: str) -> bool:
    lowered = host.strip().lower().rstrip(".")
    return lowered.endswith(".svc.cluster.local") or lowered.endswith(".svc")


def _should_use_in_cluster_pg(
    pg_url: str,
    *,
    in_cluster_psql: bool | None,
    explicit_bin_env: str,
) -> bool:
    if os.environ.get(explicit_bin_env, "").strip():
        return False
    if in_cluster_psql is True:
        return True
    if in_cluster_psql is False:
        return False
    env_toggle = os.environ.get("CBICTL_IN_CLUSTER_PSQL", "").strip().lower()
    if env_toggle in ("1", "true", "yes"):
        return True
    if env_toggle in ("0", "false", "no"):
        return False
    libpq_env, _ = parse_pg_url_to_libpq_env(pg_url)
    return _is_cluster_ip_pg_host(libpq_env["PGHOST"])


def _extract_cnpg_cluster_hint(pg_host: str | None) -> str | None:
    if not pg_host:
        return None
    first_label = pg_host.strip().lower().split(".", 1)[0]
    for suffix in ("-rw", "-ro", "-r"):
        if first_label.endswith(suffix) and len(first_label) > len(suffix):
            return first_label[: -len(suffix)]
    return None


def _pick_postgres_container(pod: dict[str, Any], *, is_cnpg: bool) -> str | None:
    names: list[str] = []
    for st in (pod.get("status") or {}).get("containerStatuses") or []:
        if isinstance(st, dict) and st.get("name"):
            names.append(str(st["name"]))
    for c in ((pod.get("spec") or {}).get("containers") or []):
        if isinstance(c, dict) and c.get("name"):
            names.append(str(c["name"]))
    if "postgres" in names:
        return "postgres"
    return "postgres" if is_cnpg else None


def _build_kubectl_exec_cmd(
    profile: dict[str, Any],
    namespace: str,
    pod_name: str,
    container_name: str | None,
    shell_args: list[str],
) -> list[str]:
    cmd = [*kubectl_base_args(profile, namespace), "exec", "-i"]
    if container_name:
        cmd.extend(["-c", container_name])
    cmd.extend([pod_name, "--", *shell_args])
    return cmd


def _discover_postgres_pod(
    profile: dict[str, Any],
    *,
    pg_pod: str | None = None,
    pg_container: str | None = None,
    pg_host: str | None = None,
    known_secrets: Iterable[str] = (),
) -> tuple[str, str | None]:
    """Discover the active CNPG primary pod (preferred, container='postgres') or legacy Postgres StatefulSet pod."""
    explicit = (pg_pod or os.environ.get("CBICTL_PG_POD") or "").strip()
    explicit_container = (pg_container or os.environ.get("CBICTL_PG_CONTAINER") or "").strip() or None
    if explicit_container and not POD_NAME_RE.fullmatch(explicit_container):
        raise SafetyGuardError(f"非法 PostgreSQL 容器名称: {explicit_container!r}")
    if explicit and not POD_NAME_RE.fullmatch(explicit):
        raise SafetyGuardError(f"非法 --pg-pod 名称: {explicit!r}")

    namespace = str(profile["namespace"])
    if explicit:
        # Inspect pods to infer `-c postgres` for CNPG pods and reject accidentally targeting a CNPG replica.
        pods_raw = run_kubectl_json(
            profile,
            ["get", "pods"],
            namespace=namespace,
            allow_not_found=True,
            known_secrets=known_secrets,
        )
        for item in (pods_raw or {}).get("items") or []:
            if not isinstance(item, dict):
                continue
            meta = item.get("metadata") or {}
            if str(meta.get("name") or "") != explicit:
                continue
            labels = meta.get("labels") or {}
            is_cnpg = bool(labels.get("cnpg.io/cluster"))
            if is_cnpg:
                role = str(labels.get("cnpg.io/instanceRole") or labels.get("role") or "").strip().lower()
                if role and role != "primary":
                    raise SafetyGuardError(
                        f"拒绝在 CNPG replica Pod {explicit!r} (role={role}) 上执行数据库操作; 请指定 CNPG primary Pod"
                    )
            container = explicit_container or _pick_postgres_container(item, is_cnpg=is_cnpg)
            return explicit, container
        return explicit, explicit_container

    pods_raw = run_kubectl_json(
        profile,
        ["get", "pods"],
        namespace=namespace,
        allow_not_found=True,
        known_secrets=known_secrets,
    )
    cluster_hint = _extract_cnpg_cluster_hint(pg_host)
    hinted_candidates: list[tuple[int, str, str | None]] = []
    candidates: list[tuple[int, int, str, str | None]] = []
    saw_hinted_cluster = False
    saw_cnpg_non_primary = False

    for item in (pods_raw or {}).get("items") or []:
        if not isinstance(item, dict):
            continue
        meta = item.get("metadata") or {}
        name = str(meta.get("name") or "")
        labels = meta.get("labels") or {}
        status = item.get("status") or {}
        if status.get("phase") != "Running" or not POD_NAME_RE.fullmatch(name):
            continue
        if labels.get("cnpg.io/jobRole") or labels.get("cnpg.io/poolerName"):
            continue
        statuses = status.get("containerStatuses") or []
        is_ready = bool(statuses) and all(bool(s.get("ready")) for s in statuses)

        cnpg_cluster = str(labels.get("cnpg.io/cluster") or "").strip()
        if cnpg_cluster:
            matches_hint = bool(cluster_hint) and cnpg_cluster.lower() == cluster_hint
            if matches_hint:
                saw_hinted_cluster = True
            role = str(labels.get("cnpg.io/instanceRole") or labels.get("role") or "").strip().lower()
            if role != "primary":
                saw_cnpg_non_primary = True
                continue
            container = explicit_container or _pick_postgres_container(item, is_cnpg=True)
            if matches_hint:
                hinted_candidates.append((0 if is_ready else 1, name, container))
            candidates.append((0 if matches_hint else 1, 0 if is_ready else 1, name, container))
            continue

        comp = str(labels.get("app.kubernetes.io/component") or "").lower()
        if comp == "db-migrate" or "db-migrate" in name.lower():
            continue
        is_legacy_pg = (
            comp == "postgres"
            or labels.get("app") == "postgres"
            or "postgres" in str(labels.get("app.kubernetes.io/name") or "").lower()
            or "postgres" in name.lower()
        )
        if not is_legacy_pg:
            continue
        container = explicit_container or _pick_postgres_container(item, is_cnpg=False)
        candidates.append((2, 0 if is_ready else 1, name, container))

    if cluster_hint and (saw_hinted_cluster or saw_cnpg_non_primary):
        if not hinted_candidates:
            raise OperationalError(
                f"命名空间 {namespace} 中目标 CNPG 集群 {cluster_hint!r} 未找到运行中的 primary Pod "
                f"(cnpg.io/instanceRole=primary; 拒绝回退至其他数据库 Pod)"
            )
        hinted_candidates.sort(key=lambda entry: (entry[0], entry[1]))
        return hinted_candidates[0][1], hinted_candidates[0][2]

    if not candidates:
        if saw_cnpg_non_primary:
            raise OperationalError(
                f"命名空间 {namespace} 中仅发现 CNPG replica Pod，未找到运行中的 CNPG primary Pod "
                f"(cnpg.io/instanceRole=primary; 可通过 --pg-pod 显式指定)"
            )
        raise OperationalError(
            f"命名空间 {namespace} 中未找到运行中的 PostgreSQL / CNPG primary Pod "
            f"(可通过 --pg-pod 或 CBICTL_PG_POD 显式指定)"
        )
    candidates.sort(key=lambda entry: (entry[0], entry[1], entry[2]))
    return candidates[0][2], candidates[0][3]


def _run_psql(
    pg_url: str,
    sql: str,
    *,
    profile: dict[str, Any] | None = None,
    known_secrets: Iterable[str],
    tuples_only: bool = True,
    timeout: int = 120,
    in_cluster_psql: bool | None = None,
    pg_pod: str | None = None,
    pg_container: str | None = None,
) -> subprocess.CompletedProcess[str]:
    libpq_env, dbname = parse_pg_url_to_libpq_env(pg_url)
    use_in_cluster = profile is not None and _should_use_in_cluster_pg(
        pg_url,
        in_cluster_psql=in_cluster_psql,
        explicit_bin_env="CBICTL_PSQL_BIN",
    )

    if use_in_cluster:
        assert profile is not None
        pod_name, container_name = _discover_postgres_pod(
            profile,
            pg_pod=pg_pod,
            pg_container=pg_container,
            pg_host=libpq_env["PGHOST"],
            known_secrets=known_secrets,
        )
        namespace = str(profile["namespace"])
        extra_flags = ["-t", "-A", "-F", "|"] if tuples_only else []
        cmd = _build_kubectl_exec_cmd(
            profile,
            namespace,
            pod_name,
            container_name,
            [
                "sh",
                "-eu",
                "-c",
                _IN_CLUSTER_PSQL_SH,
                "cbictl-psql",
                libpq_env["PGHOST"],
                libpq_env["PGPORT"],
                libpq_env.get("PGUSER", ""),
                dbname,
                libpq_env.get("PGSSLMODE", ""),
                *extra_flags,
            ],
        )
        stdin_payload = f"{libpq_env.get('PGPASSWORD', '')}\n{sql}"
        try:
            proc = subprocess.run(
                cmd,
                input=stdin_payload,
                capture_output=True,
                text=True,
                timeout=timeout,
                check=False,
            )
        except FileNotFoundError as exc:
            raise OperationalError(f"未找到 kubectl 可执行文件: {cmd[0]}") from exc
        except subprocess.TimeoutExpired as exc:
            raise OperationalError(f"kubectl exec psql 执行超时 ({timeout}s)") from exc
    else:
        psql_bin = os.environ.get("CBICTL_PSQL_BIN", "psql")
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


def _fetch_applied_migrations(
    pg_url: str,
    *,
    profile: dict[str, Any] | None = None,
    known_secrets: Iterable[str],
    in_cluster_psql: bool | None = None,
    pg_pod: str | None = None,
    pg_container: str | None = None,
) -> dict[str, str]:
    """Read version -> checksum from control.schema_migrations."""
    query = (
        "SELECT version, checksum FROM control.schema_migrations ORDER BY version ASC;\n"
    )
    proc = _run_psql(
        pg_url,
        query,
        profile=profile,
        known_secrets=known_secrets,
        tuples_only=True,
        in_cluster_psql=in_cluster_psql,
        pg_pod=pg_pod,
        pg_container=pg_container,
    )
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
    in_cluster_psql: bool | None = None,
    pg_pod: str | None = None,
    pg_container: str | None = None,
) -> dict[str, Any]:
    """Read-only inspection of control.schema_migrations checksums, pending migrations, and backups."""
    env_name = str(profile["env"])
    env_vars = dict(profile.get("env_vars") or {})
    known_secrets = extract_known_secrets(env_vars)
    pg_url = _resolve_admin_pg_url(profile)
    _register_pg_url_secrets(pg_url, known_secrets)

    used_in_cluster = _should_use_in_cluster_pg(
        pg_url,
        in_cluster_psql=in_cluster_psql,
        explicit_bin_env="CBICTL_PSQL_BIN",
    )
    resolved_pg_pod: str | None = None
    resolved_pg_container: str | None = None
    if used_in_cluster:
        libpq_env, _ = parse_pg_url_to_libpq_env(pg_url)
        resolved_pg_pod, resolved_pg_container = _discover_postgres_pod(
            profile,
            pg_pod=pg_pod,
            pg_container=pg_container,
            pg_host=libpq_env["PGHOST"],
            known_secrets=known_secrets,
        )

    repo_migrations = load_repo_migrations(repo_root)
    applied = _fetch_applied_migrations(
        pg_url,
        profile=profile,
        known_secrets=known_secrets,
        in_cluster_psql=in_cluster_psql,
        pg_pod=resolved_pg_pod or pg_pod,
        pg_container=resolved_pg_container,
    )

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

    current_schema = _latest_applied_by_scope(applied_list, "control") or _latest_applied_by_scope(
        sorted(applied.keys()), "control"
    )
    current_domain_schema = _latest_applied_by_scope(applied_list, "domain") or _latest_applied_by_scope(
        sorted(applied.keys()), "domain"
    )
    payload = {
        "env": env_name,
        "namespace": profile["namespace"],
        "admin_secret_name": DB_ADMIN_SECRET_NAME,
        "backup_pvc": DB_BACKUP_PVC_NAME,
        "runtime_auto_migrate": False,
        "in_cluster_psql": used_in_cluster,
        **({"pg_pod": resolved_pg_pod} if resolved_pg_pod else {}),
        **({"pg_container": resolved_pg_container} if resolved_pg_container else {}),
        "current_schema_version": current_schema,
        "target_schema_version": _latest_version_by_scope(repo_migrations, "control"),
        "current_domain_schema_version": current_domain_schema,
        "target_domain_schema_version": _latest_version_by_scope(repo_migrations, "domain"),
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
    in_cluster_psql: bool | None = None,
    pg_pod: str | None = None,
    pg_container: str | None = None,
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
    _register_pg_url_secrets(pg_url, known_secrets)
    libpq_env, dbname = parse_pg_url_to_libpq_env(pg_url)

    # Query current schema version before dump (best-effort if schema_migrations exists)
    current_schema: str | None = None
    try:
        applied = _fetch_applied_migrations(
            pg_url,
            profile=profile,
            known_secrets=known_secrets,
            in_cluster_psql=in_cluster_psql,
            pg_pod=pg_pod,
            pg_container=pg_container,
        )
        if applied:
            current_schema = _latest_applied_by_scope(sorted(applied.keys()), "control")
    except OperationalError:
        current_schema = None

    bdir.mkdir(parents=True, exist_ok=True)
    if backup_dir is None and not os.environ.get("CBI_PG_BACKUP_DIR"):
        try:
            os.chmod(bdir, 0o700)
        except OSError:
            pass
    reject_symlinks(dump_path)

    use_in_cluster = _should_use_in_cluster_pg(
        pg_url,
        in_cluster_psql=in_cluster_psql,
        explicit_bin_env="CBICTL_PG_DUMP_BIN",
    )

    if use_in_cluster:
        pod_name, container_name = _discover_postgres_pod(
            profile,
            pg_pod=pg_pod,
            pg_container=pg_container,
            pg_host=libpq_env["PGHOST"],
            known_secrets=known_secrets,
        )
        namespace = str(profile["namespace"])
        cmd = _build_kubectl_exec_cmd(
            profile,
            namespace,
            pod_name,
            container_name,
            [
                "sh",
                "-eu",
                "-c",
                _IN_CLUSTER_PG_DUMP_SH,
                "cbictl-pg-dump",
                libpq_env["PGHOST"],
                libpq_env["PGPORT"],
                libpq_env.get("PGUSER", ""),
                dbname,
                libpq_env.get("PGSSLMODE", ""),
            ],
        )
        try:
            bproc = subprocess.run(
                cmd,
                input=f"{libpq_env.get('PGPASSWORD', '')}\n".encode("utf-8"),
                capture_output=True,
                timeout=600,
                check=False,
            )
        except FileNotFoundError as exc:
            raise OperationalError(f"未找到 kubectl 可执行文件: {cmd[0]}") from exc
        except subprocess.TimeoutExpired as exc:
            raise OperationalError("kubectl exec pg_dump 执行超时 (600s)") from exc

        if bproc.returncode != 0:
            dump_path.unlink(missing_ok=True)
            err = redact_text(bproc.stderr.decode("utf-8", errors="replace").strip(), known_secrets)
            raise OperationalError(f"pg_dump --format=custom 失败 (exit {bproc.returncode}): {err}")
        dump_path.write_bytes(bproc.stdout)
    else:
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
        "in_cluster_psql": use_in_cluster,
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
    in_cluster_psql: bool | None = None,
    pg_pod: str | None = None,
    pg_container: str | None = None,
) -> dict[str, Any]:
    """Execute mandatory pre-migration pg_dump snapshot followed by checksum-verified platform & domain migrations."""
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

    target_control_ver = _latest_version_by_scope(repo_migrations, "control")
    target_domain_ver = _latest_version_by_scope(repo_migrations, "domain")

    if is_dry:
        return {
            "schema_version": "app-base.db-migrate.v1",
            "env": env_name,
            "namespace": profile["namespace"],
            "admin_secret_name": DB_ADMIN_SECRET_NAME,
            "backup_pvc": DB_BACKUP_PVC_NAME,
            "target_schema_version": target_control_ver,
            "target_domain_schema_version": target_domain_ver,
            "migration_count": len(repo_migrations),
            "pre_migration_backup_required": True,
            "dry_run": True,
            "executed": False,
            "reason": redact_text((reason or "").strip() or "dry-run preview", known_secrets),
            "planned_steps": [
                "1. pg_dump --format=custom pre-migration snapshot (mandatory)",
                "2. verify control.schema_migrations sha256 checksums (fail-closed on drift)",
                f"3. apply pending db/migrations/*.sql up to {target_control_ver} and db/domain-migrations/*.sql up to {target_domain_ver} in single transaction",
            ],
        }

    pg_url = _resolve_admin_pg_url(profile)
    _register_pg_url_secrets(pg_url, known_secrets)
    used_in_cluster = _should_use_in_cluster_pg(
        pg_url,
        in_cluster_psql=in_cluster_psql,
        explicit_bin_env="CBICTL_PSQL_BIN",
    )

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
            in_cluster_psql=in_cluster_psql,
            pg_pod=pg_pod,
            pg_container=pg_container,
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
    _run_psql(
        pg_url,
        bootstrap_sql,
        profile=profile,
        known_secrets=known_secrets,
        in_cluster_psql=in_cluster_psql,
        pg_pod=pg_pod,
        pg_container=pg_container,
    )
    applied_map = _fetch_applied_migrations(
        pg_url,
        profile=profile,
        known_secrets=known_secrets,
        in_cluster_psql=in_cluster_psql,
        pg_pod=pg_pod,
        pg_container=pg_container,
    )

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
        _run_psql(
            pg_url,
            "\n".join(tx_parts) + "\n",
            profile=profile,
            known_secrets=known_secrets,
            in_cluster_psql=in_cluster_psql,
            pg_pod=pg_pod,
            pg_container=pg_container,
        )

    result = {
        "schema_version": "app-base.db-migrate.v1",
        "env": env_name,
        "namespace": profile["namespace"],
        "admin_secret_name": DB_ADMIN_SECRET_NAME,
        "backup_pvc": DB_BACKUP_PVC_NAME,
        "in_cluster_psql": used_in_cluster,
        "pre_migration_backup_id": pre_backup_id,
        "db_schema_version": target_control_ver,
        "domain_schema_version": target_domain_ver,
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
    in_cluster_psql: bool | None = None,
    pg_pod: str | None = None,
    pg_container: str | None = None,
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
    _register_pg_url_secrets(pg_url, known_secrets)
    libpq_env, dbname = parse_pg_url_to_libpq_env(pg_url)

    use_in_cluster = _should_use_in_cluster_pg(
        pg_url,
        in_cluster_psql=in_cluster_psql,
        explicit_bin_env="CBICTL_PG_RESTORE_BIN",
    )

    if use_in_cluster:
        pod_name, container_name = _discover_postgres_pod(
            profile,
            pg_pod=pg_pod,
            pg_container=pg_container,
            pg_host=libpq_env["PGHOST"],
            known_secrets=known_secrets,
        )
        namespace = str(profile["namespace"])
        cmd = _build_kubectl_exec_cmd(
            profile,
            namespace,
            pod_name,
            container_name,
            [
                "sh",
                "-eu",
                "-c",
                _IN_CLUSTER_PG_RESTORE_SH,
                "cbictl-pg-restore",
                libpq_env["PGHOST"],
                libpq_env["PGPORT"],
                libpq_env.get("PGUSER", ""),
                dbname,
                libpq_env.get("PGSSLMODE", ""),
            ],
        )
        stdin_bytes = f"{libpq_env.get('PGPASSWORD', '')}\n".encode("utf-8") + dump_path.read_bytes()
        try:
            rproc = subprocess.run(cmd, input=stdin_bytes, capture_output=True, timeout=600, check=False)
        except FileNotFoundError as exc:
            raise OperationalError(f"未找到 kubectl 可执行文件: {cmd[0]}") from exc
        except subprocess.TimeoutExpired as exc:
            raise OperationalError("kubectl exec pg_restore 执行超时 (600s)") from exc

        if rproc.returncode != 0:
            err = redact_text(
                rproc.stderr.decode("utf-8", errors="replace").strip()
                or rproc.stdout.decode("utf-8", errors="replace").strip(),
                known_secrets,
            )
            raise OperationalError(f"pg_restore 失败 (exit {rproc.returncode}): {err}")
    else:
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
        applied = _fetch_applied_migrations(
            pg_url,
            profile=profile,
            known_secrets=known_secrets,
            in_cluster_psql=in_cluster_psql,
            pg_pod=pg_pod,
            pg_container=pg_container,
        )
        if applied:
            restored_schema = _latest_applied_by_scope(sorted(applied.keys()), "control")
    except OperationalError:
        pass

    result = {
        "schema_version": "app-base.db-rollback.v1",
        "env": env_name,
        "namespace": profile["namespace"],
        "backup_id": backup_meta["backup_id"],
        "dump_sha256": backup_meta["dump_sha256"],
        "in_cluster_psql": use_in_cluster,
        "restored_db_schema_version": restored_schema,
        "confirm_data_loss": True,
        "timestamp": utc_now_iso(),
        "operator": detect_operator(),
        "reason": redact_text((reason or "").strip(), known_secrets),
        "dry_run": False,
        "executed": True,
    }
    return redact_mapping(result, known_secrets)
