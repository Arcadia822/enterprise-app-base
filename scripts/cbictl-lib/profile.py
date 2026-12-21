"""Pure-data KEY=VALUE parser and profile state management for cbictl.

NEVER executes shell code, source, eval, or variable expansion when reading .env.k8s files.
"""

from __future__ import annotations

import datetime as dt
import ipaddress
import json
import os
import re
import tempfile
from pathlib import Path
from typing import Any

from redact import REDACTED, extract_known_secrets, is_sensitive_key, redact_mapping, redact_text

REPO_ROOT = Path(__file__).resolve().parents[2]
ALLOWED_ENVS = ("preview", "prod")
DEFAULT_REGISTRY = "registry.example.internal"
DEFAULT_IMAGE_PREFIX = "app-base"
DEFAULT_ETL_NAMESPACE = "bi-etl"
DEFAULT_STATUS_NAMESPACE = "status"

EXPECTED_ENV_NAMESPACES = {
    "preview": "bi-preview",
    "prod": "bi-prod",
}
FORBIDDEN_SYSTEM_NAMESPACES = frozenset(
    {"kube-system", "kube-public", "kube-node-lease", "default"}
)
FORBIDDEN_EXTERNAL_REGISTRY_HOSTS = frozenset(
    {
        "github.com",
        "ghcr.io",
        "docker.io",
        "registry-1.docker.io",
        "index.docker.io",
        "quay.io",
        "gcr.io",
        "registry.k8s.io",
        "actions.githubusercontent.com",
        "uploads.github.com",
    }
)
PRIVATE_REGISTRY_SUFFIXES = (".internal", ".local", ".lan", ".corp", ".svc.cluster.local")

ENV_KEY_RE = re.compile(r"^[A-Z][A-Z0-9_]*$")
DNS_LABEL_RE = re.compile(r"^[a-z0-9]([-a-z0-9]*[a-z0-9])?$")
REGISTRY_RE = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9._:-]*(/[a-zA-Z0-9._-]+)*$")
IMAGE_PREFIX_RE = re.compile(r"^[a-z0-9][a-z0-9._-]*(/[a-z0-9][a-z0-9._-]*)*$")
IMAGE_TAG_RE = re.compile(r"^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$")
CONTEXT_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:/@-]*$")
SAFE_PATH_RE = re.compile(r"^[^\r\n\x00]+$")

REQUIRED_PROFILE_KEYS = ("CBI_KUBECONFIG", "CBI_CONTEXT", "CBI_NAMESPACE")

# macOS OS-level symlinks that are legitimate ancestors of temp directories.
_OS_ROOT_SYMLINKS = frozenset({"/tmp", "/var", "/etc"})


class ProfileNotFoundError(ValueError):
    """Raised exclusively when an environment profile does not exist yet."""


def utc_now_iso() -> str:
    return dt.datetime.now(dt.timezone.utc).replace(microsecond=0).isoformat().replace("+00:00", "Z")


def validate_env_name(env_name: str | None) -> str:
    if not env_name or env_name not in ALLOWED_ENVS:
        raise ValueError(
            f"必须显式指定有效环境 --env preview|prod (拒绝隐式默认 prod), 当前值: {env_name!r}"
        )
    return env_name


def validate_image_tag(tag: str) -> str:
    clean = tag.strip()
    if not IMAGE_TAG_RE.fullmatch(clean):
        raise ValueError(f"非法的镜像标签 {clean!r} (必须匹配 {IMAGE_TAG_RE.pattern})")
    return clean


def validate_image_prefix(prefix: str) -> str:
    clean = prefix.strip().strip("/")
    if not clean or ".." in clean or "//" in clean or not IMAGE_PREFIX_RE.fullmatch(clean):
        raise ValueError(f"CBI_IMAGE_REPO_PREFIX 格式非法: {prefix!r}")
    return clean


def validate_private_registry(registry: str, *, extra_allowed: list[str] | None = None) -> str:
    """Allowlist private RFC1918/loopback/internal registries; reject public/GitHub registries."""
    reg = registry.strip().rstrip("/")
    if not reg or ".." in reg or "//" in reg or not REGISTRY_RE.fullmatch(reg):
        raise ValueError(
            f"CBI_REGISTRY 必须为私有镜像仓库地址 (默认 {DEFAULT_REGISTRY}): {registry!r}"
        )
    host_port = reg.split("/", 1)[0].lower()
    host = host_port.rsplit(":", 1)[0] if ":" in host_port and not host_port.startswith("[") else host_port.strip("[]")
    if host in FORBIDDEN_EXTERNAL_REGISTRY_HOSTS or any(
        host.endswith(f".{bad}") for bad in FORBIDDEN_EXTERNAL_REGISTRY_HOSTS
    ):
        raise ValueError(
            f"禁止推送至外部/公共/GitHub 仓库 ({reg}); 必须使用内网私有镜像仓库 (默认 {DEFAULT_REGISTRY})"
        )

    allowed_extra = {
        x.strip().lower().rstrip("/")
        for x in (extra_allowed or [])
        if x.strip()
    }
    env_extra = os.environ.get("CBI_ALLOWED_REGISTRIES", "")
    for item in env_extra.split(","):
        if item.strip():
            allowed_extra.add(item.strip().lower().rstrip("/"))

    if reg.lower() in allowed_extra or host_port in allowed_extra or host in allowed_extra:
        return reg

    if host == "localhost" or host.endswith(PRIVATE_REGISTRY_SUFFIXES):
        return reg

    try:
        ip = ipaddress.ip_address(host)
        if ip.is_private or ip.is_loopback or ip.is_link_local:
            return reg
        raise ValueError(
            f"CBI_REGISTRY 指向公网 IP ({reg}); 仅允许 RFC1918/回环/内网私有仓库或显式 CBI_ALLOWED_REGISTRIES"
        )
    except ValueError as exc:
        if "公网 IP" in str(exc):
            raise
        raise ValueError(
            f"CBI_REGISTRY 非受信任私有镜像仓库 ({reg}); 仅允许内网私有地址 (默认 {DEFAULT_REGISTRY})、"
            f"*.internal / *.svc.cluster.local 或显式配置 CBI_ALLOWED_REGISTRIES"
        ) from exc


def _strip_inline_comment(unquoted: str) -> str:
    """Strip unquoted inline ' #...' comments without interpreting shell syntax."""
    for idx, ch in enumerate(unquoted):
        if ch == "#" and idx > 0 and unquoted[idx - 1].isspace():
            return unquoted[:idx].rstrip()
    return unquoted


def parse_kv_text(content: str, source_label: str = "<input>") -> dict[str, str]:
    """Parse KEY=VALUE lines strictly as inert data.

    - Ignores blank lines and '#' comments.
    - Never invokes a shell, eval, or command substitution.
    - Strips one layer of matching single or double quotes without expanding variables.
    - Strips unquoted inline ' # comment' suffixes.
    - Rejects 'export ', missing '=', unclosed quotes, or invalid key identifiers (without echoing secrets).
    """
    parsed: dict[str, str] = {}
    for line_no, raw in enumerate(content.splitlines(), 1):
        stripped = raw.strip()
        if not stripped or stripped.startswith("#"):
            continue
        if stripped.startswith("export ") or stripped.startswith("export\t"):
            raise ValueError(
                f"{source_label}:{line_no}: 不允许 shell 'export' 语句; .env.k8s 仅支持纯数据 KEY=VALUE"
            )
        if "=" not in stripped:
            raise ValueError(f"{source_label}:{line_no}: 无效配置行, 必须为 KEY=VALUE 格式")
        key, _, value = stripped.partition("=")
        key = key.strip()
        value = value.strip()
        if not ENV_KEY_RE.fullmatch(key):
            raise ValueError(
                f"{source_label}:{line_no}: 非法变量名 (仅允许大写字母、数字与下划线)"
            )
        if value and value[0] in ("'", '"'):
            quote = value[0]
            if len(value) >= 2 and value[-1] == quote:
                value = value[1:-1]
            else:
                raise ValueError(f"{source_label}:{line_no}: 引号未闭合 ({key})")
        else:
            value = _strip_inline_comment(value)
        parsed[key] = value
    return parsed


def reject_symlinks(path: Path, *, allow_os_root_symlinks: bool = True) -> Path:
    """Verify path (after expanduser, BEFORE resolve) has no symlink leaf or user-level symlink ancestors."""
    expanded = path.expanduser()
    abs_path = Path(os.path.abspath(expanded))
    check = abs_path
    while True:
        check_str = str(check)
        if check.is_symlink():
            if allow_os_root_symlinks and check_str in _OS_ROOT_SYMLINKS and check != abs_path:
                pass
            else:
                raise ValueError(f"拒绝使用符号链接路径: {check}")
        if check.parent == check:
            break
        check = check.parent
    return abs_path


def _read_regular_file_nofollow(path: Path) -> str:
    reject_symlinks(path)
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0)
    try:
        fd = os.open(str(path), flags)
    except FileNotFoundError as exc:
        raise ValueError(f"配置文件不存在: {path}") from exc
    except OSError as exc:
        raise ValueError(f"拒绝读取非法/符号链接配置文件: {path} ({exc.strerror or exc})") from exc
    try:
        st = os.fstat(fd)
        if not os.path.isfile(path) or (st.st_mode & 0o170000) != 0o100000:
            raise ValueError(f"配置路径不是普通文件: {path}")
        with os.fdopen(fd, "r", encoding="utf-8") as fh:
            return fh.read()
    except Exception:
        try:
            os.close(fd)
        except OSError:
            pass
        raise


def parse_kv_file(path: Path) -> dict[str, str]:
    content = _read_regular_file_nofollow(path)
    return parse_kv_text(content, source_label=str(path))


def parse_set_assignments(items: list[str]) -> dict[str, str]:
    if not items:
        return {}
    return parse_kv_text("\n".join(items), source_label="--set")


def _check_no_shell_metachars(label: str, value: str) -> None:
    for bad in ("$(", "`", ";", "|", "&", "\n", "\r", "\x00"):
        if bad in value:
            raise ValueError(f"{label} 包含非法控制字符或 shell 元字符")


def normalize_and_validate_profile(env_name: str, raw_kv: dict[str, str]) -> dict[str, Any]:
    """Validate KV map and produce a normalized profile dict."""
    env_name = validate_env_name(env_name)
    kv = dict(raw_kv)

    # Support friendly aliases while keeping canonical CBI_* keys.
    if "CBI_KUBECONFIG" not in kv and "KUBECONFIG" in kv:
        kv["CBI_KUBECONFIG"] = kv["KUBECONFIG"]
    if "CBI_CONTEXT" not in kv and "KUBE_CONTEXT" in kv:
        kv["CBI_CONTEXT"] = kv["KUBE_CONTEXT"]
    if "CBI_NAMESPACE" not in kv and "K8S_NAMESPACE" in kv:
        kv["CBI_NAMESPACE"] = kv["K8S_NAMESPACE"]
    if "CBI_VICTORIAMETRICS_URL" not in kv and "VICTORIA_METRICS_ENDPOINT" in kv:
        kv["CBI_VICTORIAMETRICS_URL"] = kv["VICTORIA_METRICS_ENDPOINT"]

    missing = [k for k in REQUIRED_PROFILE_KEYS if not kv.get(k, "").strip()]
    if missing:
        raise ValueError(f"缺少必填环境配置项: {', '.join(missing)}")

    kubeconfig = kv["CBI_KUBECONFIG"].strip()
    context = kv["CBI_CONTEXT"].strip()
    namespace = kv["CBI_NAMESPACE"].strip()
    etl_namespace = kv.get("CBI_ETL_NAMESPACE", DEFAULT_ETL_NAMESPACE).strip() or DEFAULT_ETL_NAMESPACE
    status_namespace = kv.get("CBI_STATUS_NAMESPACE", DEFAULT_STATUS_NAMESPACE).strip() or DEFAULT_STATUS_NAMESPACE
    allowed_regs = [r.strip() for r in kv.get("CBI_ALLOWED_REGISTRIES", "").split(",") if r.strip()]
    registry = validate_private_registry(
        kv.get("CBI_REGISTRY", DEFAULT_REGISTRY).strip() or DEFAULT_REGISTRY,
        extra_allowed=allowed_regs,
    )
    image_prefix = validate_image_prefix(
        kv.get("CBI_IMAGE_REPO_PREFIX", DEFAULT_IMAGE_PREFIX).strip() or DEFAULT_IMAGE_PREFIX
    )
    strategy = (kv.get("CBI_STRATEGY", "rolling").strip() or "rolling").lower()
    default_slot = kv.get("CBI_DEFAULT_SLOT", "").strip().lower() or None

    _check_no_shell_metachars("CBI_KUBECONFIG", kubeconfig)
    if kubeconfig.startswith("-") or not SAFE_PATH_RE.fullmatch(kubeconfig):
        raise ValueError("CBI_KUBECONFIG 路径格式非法 (禁止以 '-' 开头)")
    if context.startswith("-") or not CONTEXT_RE.fullmatch(context):
        raise ValueError(f"CBI_CONTEXT 格式非法: {context!r}")
    for ns_label, ns_val in (
        ("CBI_NAMESPACE", namespace),
        ("CBI_ETL_NAMESPACE", etl_namespace),
        ("CBI_STATUS_NAMESPACE", status_namespace),
    ):
        if not DNS_LABEL_RE.fullmatch(ns_val):
            raise ValueError(f"{ns_label} 必须是合法 Kubernetes DNS 标签: {ns_val!r}")

    if namespace in FORBIDDEN_SYSTEM_NAMESPACES:
        raise ValueError(f"环境安全隔离拒绝: 禁止使用 Kubernetes 系统命名空间 {namespace!r}")

    opposite_env = "prod" if env_name == "preview" else "preview"
    forbidden_ns = EXPECTED_ENV_NAMESPACES[opposite_env]
    if namespace == forbidden_ns:
        raise ValueError(
            f"环境安全隔离拒绝: --env {env_name} 禁止指向 {opposite_env} 命名空间 {forbidden_ns!r}"
        )

    expected_ns = EXPECTED_ENV_NAMESPACES[env_name]
    allowed_raw = kv.get("CBI_ALLOWED_NAMESPACES", "").strip()
    if allowed_raw:
        allowed_namespaces = [n.strip() for n in allowed_raw.split(",") if n.strip()]
        for ns_item in allowed_namespaces:
            if not DNS_LABEL_RE.fullmatch(ns_item) or ns_item in FORBIDDEN_SYSTEM_NAMESPACES or ns_item == forbidden_ns:
                raise ValueError(f"CBI_ALLOWED_NAMESPACES 包含非法或越权命名空间: {ns_item!r}")
        if namespace not in allowed_namespaces:
            raise ValueError(
                f"命名空间 {namespace!r} 不在允许列表 CBI_ALLOWED_NAMESPACES ({', '.join(allowed_namespaces)}) 中"
            )
    else:
        if namespace != expected_ns:
            raise ValueError(
                f"环境安全隔离拒绝: --env {env_name} 仅允许默认命名空间 {expected_ns!r} "
                f"(如需自定义命名空间请显式声明 CBI_ALLOWED_NAMESPACES), 当前值: {namespace!r}"
            )
        allowed_namespaces = [namespace]

    if strategy not in ("rolling", "blue-green"):
        raise ValueError(f"CBI_STRATEGY 仅支持 rolling 或 blue-green, 当前值: {strategy!r}")
    if default_slot is not None and default_slot not in ("blue", "green"):
        raise ValueError(f"CBI_DEFAULT_SLOT 仅支持 blue 或 green, 当前值: {default_slot!r}")

    replicas_raw = kv.get("CBI_REPLICAS", "3" if env_name == "prod" else "2").strip()
    try:
        replicas = int(replicas_raw)
    except ValueError as exc:
        raise ValueError(f"CBI_REPLICAS 必须为整数, 当前值: {replicas_raw!r}") from exc
    if env_name == "prod" and replicas < 2:
        raise ValueError(f"prod 环境必须满足高可用多副本约束 (CBI_REPLICAS >= 2), 当前值: {replicas}")
    if replicas < 1:
        raise ValueError(f"CBI_REPLICAS 必须 >= 1, 当前值: {replicas}")

    app_base_url = kv.get("CBI_APP_BASE_URL", "").strip()
    api_base_url = kv.get("CBI_API_BASE_URL", app_base_url).strip()
    statuspage_url = kv.get("CBI_STATUSPAGE_URL", "").strip()
    vm_url = kv.get("CBI_VICTORIAMETRICS_URL", "").strip()

    for url_key, url_val in (
        ("CBI_APP_BASE_URL", app_base_url),
        ("CBI_API_BASE_URL", api_base_url),
        ("CBI_STATUSPAGE_URL", statuspage_url),
        ("CBI_VICTORIAMETRICS_URL", vm_url),
    ):
        if url_val:
            _check_no_shell_metachars(url_key, url_val)
            if not (url_val.startswith("http://") or url_val.startswith("https://")):
                raise ValueError(f"{url_key} 必须以 http:// 或 https:// 开头: {redact_text(url_val)!r}")

    resolve_ip_raw = kv.get("CBI_INGRESS_RESOLVE_IP", "").strip()
    if resolve_ip_raw:
        try:
            rip = ipaddress.ip_address(resolve_ip_raw)
        except ValueError as exc:
            raise ValueError(f"CBI_INGRESS_RESOLVE_IP 必须为合法 IPv4/IPv6 地址: {resolve_ip_raw!r}") from exc
        if rip.is_unspecified or rip.is_multicast or str(rip) == "255.255.255.255":
            raise ValueError(
                f"CBI_INGRESS_RESOLVE_IP 不允许未指定/组播/广播地址: {resolve_ip_raw!r}"
            )
        kv["CBI_INGRESS_RESOLVE_IP"] = str(rip)

    kv["CBI_KUBECONFIG"] = kubeconfig
    kv["CBI_CONTEXT"] = context
    kv["CBI_NAMESPACE"] = namespace
    kv["CBI_ETL_NAMESPACE"] = etl_namespace
    kv["CBI_STATUS_NAMESPACE"] = status_namespace
    kv["CBI_REGISTRY"] = registry
    kv["CBI_IMAGE_REPO_PREFIX"] = image_prefix
    kv["CBI_REPLICAS"] = str(replicas)
    kv["CBI_STRATEGY"] = strategy

    return {
        "schema_version": "app-base.env-profile.v1",
        "env": env_name,
        "kubeconfig": kubeconfig,
        "context": context,
        "namespace": namespace,
        "etl_namespace": etl_namespace,
        "status_namespace": status_namespace,
        "allowed_namespaces": allowed_namespaces,
        "registry": registry,
        "image_repo_prefix": image_prefix,
        "replicas": replicas,
        "strategy": strategy,
        "default_slot": default_slot,
        "app_base_url": app_base_url or None,
        "api_base_url": api_base_url or None,
        "statuspage_url": statuspage_url or None,
        "victoriametrics_url": vm_url or None,
        "env_vars": kv,
        "updated_at": utc_now_iso(),
    }


def _ensure_safe_dir(path: Path, *, chmod_existing: bool = True) -> None:
    reject_symlinks(path)
    existed = path.exists()
    path.mkdir(parents=True, exist_ok=True)
    if chmod_existing or not existed:
        try:
            os.chmod(path, 0o700)
        except OSError:
            pass


def _fsync_dir(directory: Path) -> None:
    try:
        dfd = os.open(str(directory), os.O_RDONLY)
        try:
            os.fsync(dfd)
        finally:
            os.close(dfd)
    except OSError:
        pass


def atomic_write_json(
    path: Path,
    payload: dict[str, Any],
    *,
    mode: int = 0o600,
    chmod_parent: bool = True,
) -> None:
    """Atomically write JSON with symlink refusal, fsync file + parent dir, and strict permissions."""
    abs_target = reject_symlinks(path)
    _ensure_safe_dir(abs_target.parent, chmod_existing=chmod_parent)
    encoded = json.dumps(payload, ensure_ascii=False, indent=2) + "\n"
    fd, tmp_name = tempfile.mkstemp(prefix=f".{abs_target.name}.", suffix=".tmp", dir=str(abs_target.parent))
    tmp_path = Path(tmp_name)
    try:
        os.chmod(tmp_path, mode)
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            handle.write(encoded)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp_path, abs_target)
        _fsync_dir(abs_target.parent)
    except Exception:
        try:
            tmp_path.unlink(missing_ok=True)
        except OSError:
            pass
        raise


def resolve_home(home: Path, *, repo_root: Path = REPO_ROOT) -> Path:
    """Resolve --home safely, rejecting symlinks and any location inside the git repository."""
    abs_home = reject_symlinks(home)
    resolved_home = abs_home.resolve()
    resolved_repo = repo_root.resolve()
    if resolved_home == resolved_repo or resolved_repo in resolved_home.parents:
        raise ValueError(
            f"安全护栏拒绝: --home ({resolved_home}) 禁止指向 git 仓库内部 ({resolved_repo})"
        )
    return resolved_home


def profile_path(home: Path, env_name: str) -> Path:
    env_name = validate_env_name(env_name)
    root = resolve_home(home)
    envs_dir = root / "environments"
    env_dir = envs_dir / env_name
    prof = env_dir / "profile.json"
    reject_symlinks(prof)
    return prof


def save_profile(home: Path, profile: dict[str, Any]) -> Path:
    path = profile_path(home, profile["env"])
    _ensure_safe_dir(resolve_home(home), chmod_existing=True)
    _ensure_safe_dir(path.parent.parent, chmod_existing=True)
    _ensure_safe_dir(path.parent, chmod_existing=True)
    atomic_write_json(path, profile, mode=0o600, chmod_parent=True)
    return path


def load_profile(home: Path, env_name: str) -> dict[str, Any]:
    path = profile_path(home, env_name)
    if not path.exists():
        raise ProfileNotFoundError(
            f"环境 {env_name!r} 尚未配置 (未找到 {path}); 请先执行 cbictl env create --env {env_name} --file <path>"
        )
    content = _read_regular_file_nofollow(path)
    try:
        data = json.loads(content)
    except json.JSONDecodeError as exc:
        raise ValueError(f"环境配置文件 JSON 损坏: {path}") from exc
    if not isinstance(data, dict) or data.get("env") != env_name:
        raise ValueError(f"环境配置文件结构损坏: {path}")
    return data


def list_profiles(home: Path) -> list[dict[str, Any]]:
    root = resolve_home(home)
    envs_dir = root / "environments"
    if not envs_dir.is_dir():
        return []
    reject_symlinks(envs_dir)
    out: list[dict[str, Any]] = []
    for env_name in ALLOWED_ENVS:
        prof = envs_dir / env_name / "profile.json"
        if prof.exists():
            data = json.loads(_read_regular_file_nofollow(prof))
            out.append(
                {
                    "env": data.get("env", env_name),
                    "namespace": data.get("namespace"),
                    "context": data.get("context"),
                    "registry": data.get("registry"),
                    "replicas": data.get("replicas"),
                    "strategy": data.get("strategy"),
                    "updated_at": data.get("updated_at"),
                }
            )
    return out


def redact_profile_for_display(profile: dict[str, Any]) -> dict[str, Any]:
    """Return a display-safe copy of profile with all secrets strictly redacted."""
    env_vars = profile.get("env_vars", {})
    known_secrets = extract_known_secrets(env_vars if isinstance(env_vars, dict) else {})
    safe_vars: dict[str, str] = {}
    redacted_keys: list[str] = []
    if isinstance(env_vars, dict):
        for k in sorted(env_vars.keys()):
            val = str(env_vars[k])
            if is_sensitive_key(k):
                safe_vars[k] = REDACTED if val else ""
                if val:
                    redacted_keys.append(k)
            else:
                safe_vars[k] = redact_text(val, known_secrets)
    copy_obj = {k: v for k, v in profile.items() if k != "env_vars"}
    safe_copy = redact_mapping(copy_obj, known_secrets)
    safe_copy["env_vars"] = safe_vars
    safe_copy["redacted_key_count"] = len(redacted_keys)
    return safe_copy
