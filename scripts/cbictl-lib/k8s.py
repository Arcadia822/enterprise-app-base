"""Kubernetes / K3s safe command execution and HA zero-downtime rollout operations."""

from __future__ import annotations

import http.client
import ipaddress
import json
import os
import re
import shutil
import socket
import ssl
import subprocess
import tempfile
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any, Iterable

from profile import (
    DEFAULT_ETL_NAMESPACE,
    DEFAULT_IMAGE_PREFIX,
    DEFAULT_REGISTRY,
    DEFAULT_STATUS_NAMESPACE,
    reject_symlinks,
    resolve_home,
    validate_image_tag,
)
from receipts import build_deployment_receipt, detect_git_sha, write_deployment_receipt
from redact import extract_known_secrets, is_sensitive_key, redact_text

WORKLOAD_DEPLOYMENTS = ("app-base-api", "app-base-web")
COMPONENT_DEPLOYMENT_MAP = {
    "api": "app-base-api",
    "web": "app-base-web",
}
BASE_IMAGE_NAMES = {
    "api": "registry.example.internal/app-base/api",
    "web": "registry.example.internal/app-base/web",
    "pipeline": "registry.example.internal/app-base/pipeline",
    "status-page": "registry.example.internal/app-base/status-page",
}
DIGEST_IN_IMAGE_RE = re.compile(r"(sha256:[0-9a-f]{64})")
ALLOWED_SCOPES = ("app", "status", "etl")
DB_ADMIN_SECRET_NAME = "app-base-db-admin"
DB_ADMIN_SECRET_KEYS = frozenset(
    {
        "CONTROL_PLANE_ADMIN_PG_URL",
        "MIGRATION_DATABASE_URL",
        "PG_ADMIN_URL",
        "DATABASE_ADMIN_URL",
        "CBI_DB_ADMIN_URL",
    }
)


class SafetyGuardError(ValueError):
    """Raised when an operator safety invariant fails (exit code 2)."""


class OperationalError(RuntimeError):
    """Raised when a cluster or runtime operation fails (exit code 1)."""


def validate_mutation_flags(
    *,
    yes: bool,
    dry_run: bool,
    reason: str | None,
    action_label: str,
) -> bool:
    """Enforce fail-closed dry-run default and mutual --yes + --reason requirement.

    Returns True when execution should proceed in dry-run mode, False for live execution.
    """
    reason_clean = (reason or "").strip()
    if yes and dry_run:
        raise SafetyGuardError(f"{action_label}: 不能同时指定 --yes 与 --dry-run")
    if yes and not reason_clean:
        raise SafetyGuardError(
            f"{action_label}: 真实变更必须同时提供 --yes 与非空 --reason \"<审计原因>\""
        )
    if reason_clean and not yes and not dry_run:
        raise SafetyGuardError(
            f"{action_label}: 仅提供 --reason 但未指定 --yes; 真实执行必须同时提供 --yes --reason, 预演请使用 --dry-run 或省略两者"
        )
    if not yes:
        return True
    return False


def kubectl_base_args(profile: dict[str, Any], namespace: str | None = None) -> list[str]:
    kubectl_bin = os.environ.get("CBICTL_KUBECTL_BIN", "kubectl")
    args = [
        kubectl_bin,
        f"--kubeconfig={profile['kubeconfig']}",
        f"--context={profile['context']}",
        "--request-timeout=20s",
    ]
    if namespace:
        args.extend(["-n", namespace])
    return args


def run_kubectl(
    profile: dict[str, Any],
    subargs: list[str],
    *,
    namespace: str | None = None,
    stdin_text: str | None = None,
    timeout: int = 120,
    check: bool = True,
    known_secrets: Iterable[str] = (),
) -> subprocess.CompletedProcess[str]:
    cmd = [*kubectl_base_args(profile, namespace), *subargs]
    try:
        proc = subprocess.run(
            cmd,
            input=stdin_text,
            capture_output=True,
            text=True,
            timeout=timeout,
            check=False,
        )
    except FileNotFoundError as exc:
        raise OperationalError(f"未找到 kubectl 可执行文件: {cmd[0]}") from exc
    except subprocess.TimeoutExpired as exc:
        raise OperationalError(f"kubectl 执行超时 ({timeout}s): {' '.join(subargs[:4])}") from exc

    if check and proc.returncode != 0:
        err = redact_text(proc.stderr.strip() or proc.stdout.strip(), known_secrets)
        raise OperationalError(f"kubectl {' '.join(subargs[:3])} 失败 (exit {proc.returncode}): {err}")
    return proc


def is_database_pod(pod: dict[str, Any]) -> bool:
    """Return True for CloudNativePG pods (instances/jobs/poolers) or legacy PostgreSQL/migration pods."""
    meta = pod.get("metadata") or {}
    name = str(meta.get("name") or "")
    labels = meta.get("labels") or {}
    if labels.get("cnpg.io/cluster") or labels.get("cnpg.io/jobRole") or labels.get("cnpg.io/poolerName"):
        return True
    comp = str(labels.get("app.kubernetes.io/component") or "").lower()
    app_name = str(labels.get("app.kubernetes.io/name") or "").lower()
    legacy_app = str(labels.get("app") or "").lower()
    if comp in ("postgres", "postgresql", "database", "db", "db-migrate"):
        return True
    if legacy_app == "postgres" or legacy_app.endswith("-postgres"):
        return True
    if app_name == "postgres" or app_name.endswith("-postgres") or app_name.endswith("-db-migrate"):
        return True
    if name.endswith("-postgres-0") or "-postgres-" in name:
        return True
    return False


def validate_resolve_ip(resolve_ip: str | None) -> str | None:
    """Validate an optional IPv4/IPv6 unicast literal used to override Ingress DNS resolution."""
    if resolve_ip is None:
        return None
    clean = resolve_ip.strip()
    if not clean:
        return None
    try:
        ip = ipaddress.ip_address(clean)
    except ValueError as exc:
        raise SafetyGuardError(f"非法 --resolve-ip / CBI_INGRESS_RESOLVE_IP 地址: {resolve_ip!r}") from exc
    if ip.is_unspecified or ip.is_multicast or str(ip) == "255.255.255.255":
        raise SafetyGuardError(
            f"非法 --resolve-ip / CBI_INGRESS_RESOLVE_IP 地址 (不允许未指定/组播/广播地址): {resolve_ip!r}"
        )
    return str(ip)


def validate_ca_file(ca_file: str | None) -> str:
    """Validate an optional custom CA bundle file path (rejects symlinks and missing files)."""
    if not ca_file or not ca_file.strip():
        return ""
    ca_path = reject_symlinks(Path(ca_file.strip()))
    if not ca_path.is_file():
        raise SafetyGuardError(f"CA 证书文件不存在: {ca_path}")
    return str(ca_path)


def resolve_ingress_ip(profile: dict[str, Any], cli_resolve_ip: str | None = None) -> str | None:
    """Resolve effective Ingress IP override: CLI flag > CBI_INGRESS_RESOLVE_IP env > profile env_vars."""
    raw = (
        (cli_resolve_ip or "").strip()
        or os.environ.get("CBI_INGRESS_RESOLVE_IP", "").strip()
        or str((profile.get("env_vars") or {}).get("CBI_INGRESS_RESOLVE_IP") or "").strip()
    )
    return validate_resolve_ip(raw)


def _is_ip_literal(host: str | None) -> bool:
    if not host:
        return False
    try:
        ipaddress.ip_address(host.strip("[]"))
        return True
    except ValueError:
        return False


class _NoHttpsDowngradeRedirectHandler(urllib.request.HTTPRedirectHandler):
    """Refuse https:// -> http:// protocol downgrade redirects fail-closed."""

    def redirect_request(
        self,
        req: urllib.request.Request,
        fp: Any,
        code: int,
        msg: str,
        headers: Any,
        newurl: str,
    ) -> Any:
        orig_scheme = urllib.parse.urlsplit(req.full_url).scheme.lower()
        dest_scheme = urllib.parse.urlsplit(newurl).scheme.lower()
        if orig_scheme == "https" and dest_scheme != "https":
            raise urllib.error.URLError(
                f"拒绝将 HTTPS 请求降级重定向至非 HTTPS 地址: {newurl}"
            )
        return super().redirect_request(req, fp, code, msg, headers, newurl)


class _ResolvedHTTPConnection(http.client.HTTPConnection):
    def __init__(
        self,
        host: str,
        port: int | None = None,
        *,
        resolve_ip: str,
        timeout: float = 5.0,
        **kwargs: Any,
    ) -> None:
        super().__init__(host, port=port, timeout=timeout, **kwargs)
        self._resolve_ip = resolve_ip

    def connect(self) -> None:
        self.sock = socket.create_connection((self._resolve_ip, self.port), self.timeout, self.source_address)
        if self._tunnel_host:
            self._tunnel()


class _ResolvedHTTPSConnection(http.client.HTTPSConnection):
    def __init__(
        self,
        host: str,
        port: int | None = None,
        *,
        resolve_ip: str,
        timeout: float = 5.0,
        context: ssl.SSLContext | None = None,
        **kwargs: Any,
    ) -> None:
        super().__init__(host, port=port, timeout=timeout, context=context, **kwargs)
        self._resolve_ip = resolve_ip

    def connect(self) -> None:
        raw_sock = socket.create_connection((self._resolve_ip, self.port), self.timeout, self.source_address)
        if self._tunnel_host:
            self.sock = raw_sock
            self._tunnel()
            server_hostname = self._tunnel_host
        else:
            server_hostname = self.host
        self.sock = self._context.wrap_socket(raw_sock, server_hostname=server_hostname)


class _ResolvedHTTPHandler(urllib.request.HTTPHandler):
    def __init__(self, resolve_ip: str, origin_host: str) -> None:
        super().__init__()
        self._resolve_ip = resolve_ip
        self._origin_host = origin_host.lower()

    def http_open(self, req: urllib.request.Request) -> Any:
        req_host = (urllib.parse.urlsplit(req.full_url).hostname or "").lower()
        if req_host == self._origin_host and not _is_ip_literal(req_host):
            rip = self._resolve_ip
            return self.do_open(
                lambda host, **kw: _ResolvedHTTPConnection(host, resolve_ip=rip, **kw),
                req,
            )
        return super().http_open(req)


class _ResolvedHTTPSHandler(urllib.request.HTTPSHandler):
    def __init__(self, resolve_ip: str, origin_host: str, context: ssl.SSLContext | None = None) -> None:
        super().__init__(context=context)
        self._resolve_ip = resolve_ip
        self._origin_host = origin_host.lower()

    def https_open(self, req: urllib.request.Request) -> Any:
        req_host = (urllib.parse.urlsplit(req.full_url).hostname or "").lower()
        if req_host == self._origin_host and not _is_ip_literal(req_host):
            rip = self._resolve_ip
            ctx = self._context
            return self.do_open(
                lambda host, **kw: _ResolvedHTTPSConnection(
                    host,
                    resolve_ip=rip,
                    context=kw.pop("context", ctx),
                    **kw,
                ),
                req,
            )
        return super().https_open(req)


def open_http_request(
    req: urllib.request.Request,
    *,
    timeout: float = 5.0,
    resolve_ip: str | None = None,
    ca_file: str = "",
    bypass_proxy: bool = False,
) -> Any:
    """Open an HTTP(S) request, optionally connecting directly to resolve_ip for origin host while preserving Host & TLS SNI."""
    valid_ip = validate_resolve_ip(resolve_ip)
    valid_ca = validate_ca_file(ca_file)
    ssl_ctx = ssl.create_default_context(cafile=valid_ca) if valid_ca else None

    parsed = urllib.parse.urlsplit(req.full_url)
    origin_host = (parsed.hostname or "").lower()
    use_resolved = bool(valid_ip) and bool(origin_host) and not _is_ip_literal(origin_host)
    if use_resolved:
        assert valid_ip is not None
        opener = urllib.request.build_opener(
            urllib.request.ProxyHandler({}),
            _NoHttpsDowngradeRedirectHandler(),
            _ResolvedHTTPHandler(valid_ip, origin_host),
            _ResolvedHTTPSHandler(valid_ip, origin_host, context=ssl_ctx),
        )
        return opener.open(req, timeout=timeout)

    handlers: list[Any] = [_NoHttpsDowngradeRedirectHandler()]
    if bypass_proxy:
        handlers.insert(0, urllib.request.ProxyHandler({}))
    if ssl_ctx is not None:
        handlers.append(urllib.request.HTTPSHandler(context=ssl_ctx))
    opener = urllib.request.build_opener(*handlers)
    return opener.open(req, timeout=timeout)


def run_kubectl_json(
    profile: dict[str, Any],
    subargs: list[str],
    *,
    namespace: str | None = None,
    timeout: int = 30,
    allow_not_found: bool = False,
    allow_missing_crd: bool = False,
    known_secrets: Iterable[str] = (),
) -> dict[str, Any] | None:
    proc = run_kubectl(
        profile,
        [*subargs, "-o", "json"],
        namespace=namespace,
        timeout=timeout,
        check=False,
        known_secrets=known_secrets,
    )
    if proc.returncode != 0:
        stderr_lower = proc.stderr.lower()
        if allow_not_found and ("notfound" in stderr_lower or "not found" in stderr_lower):
            return None
        if allow_missing_crd and (
            "doesn't have a resource type" in stderr_lower
            or "no matches for kind" in stderr_lower
            or "the server could not find the requested resource" in stderr_lower
            or "notfound" in stderr_lower
            or "not found" in stderr_lower
        ):
            return None
        err = redact_text(proc.stderr.strip() or proc.stdout.strip(), known_secrets)
        raise OperationalError(f"kubectl {' '.join(subargs[:3])} 失败 (exit {proc.returncode}): {err}")
    try:
        parsed = json.loads(proc.stdout or "{}")
    except json.JSONDecodeError as exc:
        raise OperationalError(f"kubectl 返回无效 JSON: {exc}") from exc
    return parsed if isinstance(parsed, dict) else {}


def prepare_namespace_and_secrets(
    profile: dict[str, Any],
    *,
    yes: bool,
    dry_run: bool,
    reason: str | None,
) -> dict[str, Any]:
    """Prepare target namespace and K8s Secret (piped via stdin, never CLI argv)."""
    is_dry = validate_mutation_flags(
        yes=yes,
        dry_run=dry_run,
        reason=reason,
        action_label="env create --prepare-namespace",
    )
    env_vars: dict[str, str] = dict(profile.get("env_vars") or {})
    known_secrets = extract_known_secrets(env_vars)
    namespace = str(profile["namespace"])
    secret_name = "app-base-secrets"

    secret_keys = sorted(
        k for k, v in env_vars.items()
        if is_sensitive_key(k) and k not in DB_ADMIN_SECRET_KEYS and str(v) != ""
    )
    admin_secret_keys = sorted(
        k for k, v in env_vars.items()
        if k in DB_ADMIN_SECRET_KEYS and str(v) != ""
    )
    plan = {
        "namespace": namespace,
        "secret_name": secret_name,
        "secret_key_names": secret_keys,
        "admin_secret_name": DB_ADMIN_SECRET_NAME,
        "admin_secret_key_names": admin_secret_keys,
        "dry_run": is_dry,
        "executed": False,
    }
    if is_dry:
        planned = [
            f"ensure Namespace/{namespace}",
            f"apply Secret/{secret_name} in {namespace} ({len(secret_keys)} redacted runtime keys via stdin)",
        ]
        if admin_secret_keys:
            planned.append(
                f"apply Secret/{DB_ADMIN_SECRET_NAME} in {namespace} ({len(admin_secret_keys)} redacted DB admin keys via stdin)"
            )
        plan["planned_actions"] = planned
        return plan

    ns_manifest = {
        "apiVersion": "v1",
        "kind": "Namespace",
        "metadata": {
            "name": namespace,
            "labels": {
                "app.kubernetes.io/part-of": "app-base",
                "app-base.example.internal/env": str(profile["env"]),
            },
        },
    }
    run_kubectl(
        profile,
        ["apply", "-f", "-"],
        stdin_text=json.dumps(ns_manifest),
        known_secrets=known_secrets,
    )

    if secret_keys:
        secret_manifest = {
            "apiVersion": "v1",
            "kind": "Secret",
            "metadata": {
                "name": secret_name,
                "namespace": namespace,
                "labels": {
                    "app.kubernetes.io/part-of": "app-base",
                    "app-base.example.internal/env": str(profile["env"]),
                },
            },
            "type": "Opaque",
            "stringData": {k: str(env_vars[k]) for k in secret_keys},
        }
        run_kubectl(
            profile,
            ["apply", "-f", "-"],
            namespace=namespace,
            stdin_text=json.dumps(secret_manifest),
            known_secrets=known_secrets,
        )

    if admin_secret_keys:
        admin_secret_manifest = {
            "apiVersion": "v1",
            "kind": "Secret",
            "metadata": {
                "name": DB_ADMIN_SECRET_NAME,
                "namespace": namespace,
                "labels": {
                    "app.kubernetes.io/part-of": "app-base",
                    "app.kubernetes.io/component": "db-migrate",
                    "app-base.example.internal/env": str(profile["env"]),
                },
            },
            "type": "Opaque",
            "stringData": {k: str(env_vars[k]) for k in admin_secret_keys},
        }
        run_kubectl(
            profile,
            ["apply", "-f", "-"],
            namespace=namespace,
            stdin_text=json.dumps(admin_secret_manifest),
            known_secrets=known_secrets,
        )

    plan["executed"] = True
    plan["reason"] = redact_text((reason or "").strip(), known_secrets)
    return plan


def _extract_deployment_strategy(dep: dict[str, Any]) -> dict[str, Any]:
    spec = dep.get("spec") if isinstance(dep.get("spec"), dict) else {}
    strategy = spec.get("strategy") if isinstance(spec.get("strategy"), dict) else {}
    stype = strategy.get("type", "RollingUpdate")
    ru = strategy.get("rollingUpdate") if isinstance(strategy.get("rollingUpdate"), dict) else {}
    return {
        "type": stype,
        "maxUnavailable": ru.get("maxUnavailable"),
        "maxSurge": ru.get("maxSurge"),
    }


def _is_zero_downtime_rolling(strategy: dict[str, Any]) -> bool:
    if strategy.get("type") != "RollingUpdate":
        return False
    max_unavail = strategy.get("maxUnavailable")
    max_surge = strategy.get("maxSurge")
    unavail_ok = max_unavail in (0, "0", "0%")
    surge_ok = max_surge not in (None, 0, "0", "0%")
    return unavail_ok and surge_ok


def _read_service_slot(profile: dict[str, Any], svc_name: str, known_secrets: Iterable[str]) -> tuple[bool, str | None]:
    svc = run_kubectl_json(
        profile,
        ["get", "service", svc_name],
        namespace=str(profile["namespace"]),
        allow_not_found=True,
        known_secrets=known_secrets,
    )
    if not svc:
        return False, None
    selector = (svc.get("spec") or {}).get("selector") or {}
    slot = selector.get("app.kubernetes.io/slot")
    return True, str(slot) if slot in ("blue", "green") else None


def detect_active_slot(profile: dict[str, Any], known_secrets: Iterable[str] = ()) -> str:
    """Inspect both app-base-api and app-base-web Service selectors to detect slot, rolling, uninitialized, or split-brain."""
    api_exists, api_slot = _read_service_slot(profile, "app-base-api", known_secrets)
    web_exists, web_slot = _read_service_slot(profile, "app-base-web", known_secrets)
    if not api_exists and not web_exists:
        return "uninitialized"
    if api_exists and web_exists and api_slot != web_slot:
        return f"split:{api_slot or 'none'}/{web_slot or 'none'}"
    chosen = api_slot if api_exists else web_slot
    return chosen if chosen in ("blue", "green") else "rolling"


def strip_image_tag(image_ref: str) -> str:
    """Strip :tag or @sha256:... without corrupting registry host:port (e.g. registry.example.internal)."""
    no_digest, _, _ = image_ref.partition("@")
    last_slash = no_digest.rfind("/")
    last_colon = no_digest.rfind(":")
    if last_colon > last_slash:
        return no_digest[:last_colon]
    return no_digest


def _load_latest_build_images(
    home: Path,
    env_name: str,
    registry: str,
    prefix: str,
    image_tag: str | None,
    *,
    build_manifest: Path | None = None,
) -> list[dict[str, Any]]:
    explicit_tag = validate_image_tag(image_tag) if image_tag else None
    manifest_path = (
        reject_symlinks(build_manifest)
        if build_manifest is not None
        else (resolve_home(home) / "builds" / f"latest-{env_name}.json")
    )
    all_components = ("api", "web", "pipeline", "status-page")
    fallback_tag = explicit_tag or f"{env_name}-latest"
    if manifest_path.is_file() and not manifest_path.is_symlink():
        try:
            data = json.loads(manifest_path.read_text(encoding="utf-8"))
            comps = data.get("components")
            if isinstance(comps, list) and comps:
                out: list[dict[str, Any]] = []
                seen_comps: set[str] = set()
                for item in comps:
                    if not isinstance(item, dict):
                        continue
                    comp = str(item.get("component", ""))
                    if not comp:
                        continue
                    seen_comps.add(comp)
                    manifest_tag = str(item.get("tag", ""))
                    if explicit_tag and explicit_tag != manifest_tag:
                        # Explicit --image-tag overrides stale latest-<env>.json image & digest!
                        out.append(
                            {
                                "component": comp,
                                "image": f"{registry}/{prefix}/{comp}:{explicit_tag}",
                                "tag": explicit_tag,
                                "digest": None,
                            }
                        )
                    else:
                        tag_val = explicit_tag or manifest_tag
                        img = str(item.get("image") or f"{registry}/{prefix}/{comp}:{tag_val}")
                        out.append(
                            {
                                "component": comp,
                                "image": img,
                                "tag": tag_val,
                                "digest": item.get("digest"),
                            }
                        )
                if out:
                    # Backfill any unbuilt components so single-component builds never leave other scopes unpinned (:latest).
                    for comp in all_components:
                        if comp not in seen_comps:
                            out.append(
                                {
                                    "component": comp,
                                    "image": f"{registry}/{prefix}/{comp}:{fallback_tag}",
                                    "tag": fallback_tag,
                                    "digest": None,
                                }
                            )
                    return out
        except (OSError, json.JSONDecodeError):
            pass

    return [
        {
            "component": comp,
            "image": f"{registry}/{prefix}/{comp}:{fallback_tag}",
            "tag": fallback_tag,
            "digest": None,
        }
        for comp in all_components
    ]


def _load_latest_deployment_receipt(home: Path, env_name: str, scope: str = "app") -> dict[str, Any] | None:
    """Load per-scope latest-<env>-<scope>-deployment-receipt-v1.json (falling back to global latest-<env>)."""
    receipts_dir = resolve_home(home) / "receipts"
    candidates = [
        receipts_dir / f"latest-{env_name}-{scope}-deployment-receipt-v1.json",
        receipts_dir / f"latest-{env_name}-deployment-receipt-v1.json",
    ]
    for latest_path in candidates:
        if not latest_path.is_file() or latest_path.is_symlink():
            continue
        try:
            data = json.loads(latest_path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            continue
        if isinstance(data, dict):
            return data
    return None


def _probe_http_simple(
    url: str,
    timeout: float = 5.0,
    *,
    resolve_ip: str | None = None,
) -> dict[str, Any]:
    req = urllib.request.Request(url, method="GET", headers={"Accept": "application/json"})
    try:
        with open_http_request(req, timeout=timeout, resolve_ip=resolve_ip) as resp:
            return {"url": url, "ok": 200 <= resp.status < 300, "http_status": resp.status}
    except urllib.error.HTTPError as exc:
        return {"url": url, "ok": False, "http_status": exc.code, "error": f"HTTP {exc.code}"}
    except (urllib.error.URLError, TimeoutError, OSError) as exc:
        return {"url": url, "ok": False, "http_status": None, "error": str(exc)}


def _collect_live_image_digests(
    profile: dict[str, Any],
    namespace: str,
    *,
    active_slot: str | None = None,
    known_secrets: Iterable[str] = (),
) -> list[dict[str, Any]]:
    pods = run_kubectl_json(
        profile,
        ["get", "pods"],
        namespace=namespace,
        allow_not_found=True,
        known_secrets=known_secrets,
    )
    all_items = [
        item
        for item in (pods or {}).get("items", [])
        if isinstance(item, dict)
        and not (item.get("metadata") or {}).get("deletionTimestamp")
        and not is_database_pod(item)
    ]
    if active_slot in ("blue", "green"):
        slotted_items = [
            item
            for item in all_items
            if ((item.get("metadata") or {}).get("labels") or {}).get("app.kubernetes.io/slot") in ("blue", "green")
        ]
        filtered_items = (
            [
                item
                for item in slotted_items
                if ((item.get("metadata") or {}).get("labels") or {}).get("app.kubernetes.io/slot") == active_slot
            ]
            if slotted_items
            else all_items
        )
    else:
        unslotted_items = [
            item
            for item in all_items
            if ((item.get("metadata") or {}).get("labels") or {}).get("app.kubernetes.io/slot") not in ("blue", "green")
        ]
        filtered_items = unslotted_items or all_items

    found: dict[str, dict[str, Any]] = {}
    for item in filtered_items:
        phase = str((item.get("status") or {}).get("phase") or "")
        if phase in ("Succeeded", "Failed"):
            continue
        labels = (item.get("metadata") or {}).get("labels") or {}
        comp = labels.get("app.kubernetes.io/component") or labels.get("app.kubernetes.io/name") or "unknown"
        statuses = (item.get("status") or {}).get("containerStatuses") or []
        for st in statuses:
            image = str(st.get("image") or "")
            image_id = str(st.get("imageID") or "")
            match = DIGEST_IN_IMAGE_RE.search(image_id) or DIGEST_IN_IMAGE_RE.search(image)
            digest = match.group(1) if match else None
            after_slash = image.rsplit("/", 1)[-1]
            tag = after_slash.rsplit(":", 1)[1] if ":" in after_slash else ""
            if comp not in found:
                found[comp] = {
                    "component": comp,
                    "image": image,
                    "tag": tag,
                    "digest": digest,
                }
    return list(found.values())


def _write_staged_kustomization(
    staging_dir: Path,
    *,
    repo_root: Path,
    overlay_dir: Path,
    namespace: str,
    planned_images: list[dict[str, Any]],
    replicas: int,
    target_slot: str,
    bootstrap_slot_selector: bool,
    scope: str,
) -> Path:
    """Create a self-contained single-revision Kustomize overlay in staging_dir (LoadRestrictionsRootOnly safe)."""
    k8s_root = (repo_root / "deploy" / "k8s").resolve()
    resolved_overlay = overlay_dir.resolve()
    if resolved_overlay == k8s_root or k8s_root in resolved_overlay.parents:
        copied_k8s = staging_dir / "k8s"
        shutil.copytree(k8s_root, copied_k8s)
        rel_overlay = str(Path("k8s") / resolved_overlay.relative_to(k8s_root))
    else:
        copied_overlay = staging_dir / "overlay"
        shutil.copytree(resolved_overlay, copied_overlay)
        rel_overlay = "overlay"

    lines = [
        "apiVersion: kustomize.config.k8s.io/v1beta1",
        "kind: Kustomization",
        f"namespace: {namespace}",
        "resources:",
        f"  - {rel_overlay}",
    ]

    # Pin exact image refs (digest if available, else validated tag) so kubectl apply creates ONE atomic revision.
    image_entries: list[str] = []
    for img in planned_images:
        comp = img.get("component")
        if comp not in BASE_IMAGE_NAMES:
            continue
        new_name = strip_image_tag(str(img["image"]))
        image_entries.append(f"  - name: {BASE_IMAGE_NAMES[comp]}")
        image_entries.append(f"    newName: {new_name}")
        if img.get("digest"):
            image_entries.append(f"    digest: {img['digest']}")
        elif img.get("tag"):
            image_entries.append(f"    newTag: \"{img['tag']}\"")
    if image_entries:
        lines.append("images:")
        lines.extend(image_entries)

    if scope == "app":
        if target_slot in ("blue", "green"):
            other_slot = "green" if target_slot == "blue" else "blue"
            lines.extend(
                [
                    "replicas:",
                    f"  - name: app-base-api-{target_slot}",
                    f"    count: {replicas}",
                    f"  - name: app-base-web-{target_slot}",
                    f"    count: {replicas}",
                ]
            )
            # Exclude the currently active/other slot Deployments from the rendered stream
            # so kubectl apply NEVER overwrites or restarts the live active slot!
            omit_patch = staging_dir / "omit-other-slot.yaml"
            omit_patch.write_text(
                f"apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: app-base-api-{other_slot}\n$patch: delete\n---\n"
                f"apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: app-base-web-{other_slot}\n$patch: delete\n",
                encoding="utf-8",
            )
            patches = ["omit-other-slot.yaml"]
            if bootstrap_slot_selector:
                # On first-time Blue/Green bootstrap (no Services exist yet), seed selector to target_slot
                # so traffic never spreads across unslotted or standby pods.
                svc_patch = staging_dir / "bootstrap-service-slot.yaml"
                svc_patch.write_text(
                    f"apiVersion: v1\nkind: Service\nmetadata:\n  name: app-base-api\nspec:\n  selector:\n    app.kubernetes.io/slot: {target_slot}\n---\n"
                    f"apiVersion: v1\nkind: Service\nmetadata:\n  name: app-base-web\nspec:\n  selector:\n    app.kubernetes.io/slot: {target_slot}\n",
                    encoding="utf-8",
                )
                patches.append("bootstrap-service-slot.yaml")
            lines.append("patches:")
            for p in patches:
                lines.append(f"  - path: {p}")
        else:
            lines.extend(
                [
                    "replicas:",
                    "  - name: app-base-api",
                    f"    count: {replicas}",
                    "  - name: app-base-web",
                    f"    count: {replicas}",
                ]
            )

    (staging_dir / "kustomization.yaml").write_text("\n".join(lines) + "\n", encoding="utf-8")
    return staging_dir


def _patch_services_atomically(
    profile: dict[str, Any],
    namespace: str,
    *,
    target_slot: str,
    previous_slot: str | None,
    known_secrets: Iterable[str],
) -> None:
    """Patch api and web Service selectors to target_slot; revert api if web patch fails (zero split-brain)."""
    patch_payload = json.dumps({"spec": {"selector": {"app.kubernetes.io/slot": target_slot}}})
    run_kubectl(
        profile,
        ["patch", "service", "app-base-api", "--type=merge", "-p", patch_payload],
        namespace=namespace,
        timeout=30,
        known_secrets=known_secrets,
    )
    try:
        run_kubectl(
            profile,
            ["patch", "service", "app-base-web", "--type=merge", "-p", patch_payload],
            namespace=namespace,
            timeout=30,
            known_secrets=known_secrets,
        )
    except Exception:
        if previous_slot in ("blue", "green"):
            revert_payload = json.dumps({"spec": {"selector": {"app.kubernetes.io/slot": previous_slot}}})
            run_kubectl(
                profile,
                ["patch", "service", "app-base-api", "--type=merge", "-p", revert_payload],
                namespace=namespace,
                timeout=30,
                check=False,
                known_secrets=known_secrets,
            )
        raise


def execute_rollout_action(
    *,
    repo_root: Path,
    home: Path,
    profile: dict[str, Any],
    action: str,
    yes: bool,
    dry_run: bool,
    reason: str | None,
    to_slot: str | None = None,
    image_tag: str | None = None,
    manifest_dir: Path | None = None,
    build_manifest: Path | None = None,
    db_migrate_manifest: Path | None = None,
    backup_id: str | None = None,
    backup_dir: Path | None = None,
    scope: str = "app",
    timeout: int = 180,
    receipt_out: Path | None = None,
) -> dict[str, Any]:
    """Execute deploy, upgrade, or rollback with dry-run default and atomic receipt output."""
    if action not in ("deploy", "upgrade", "rollback"):
        raise SafetyGuardError(f"不支持的发布动作: {action!r}")
    if scope not in ALLOWED_SCOPES:
        raise SafetyGuardError(f"--scope 仅支持 {'|'.join(ALLOWED_SCOPES)}, 当前值: {scope!r}")
    if to_slot is not None and to_slot not in ("blue", "green"):
        raise SafetyGuardError(f"--to-slot 仅支持 blue 或 green, 当前值: {to_slot!r}")
    if scope != "app" and to_slot is not None:
        raise SafetyGuardError(f"--scope {scope} 不支持蓝绿 --to-slot 切流")
    if action == "rollback" and scope == "etl":
        raise SafetyGuardError(
            "安全护栏拒绝: --scope etl (Kubernetes CronJob) 不支持 kubectl rollout undo; "
            "请改用 cbictl --env <env> deploy --scope etl --image-tag <previous-tag> (或 --build-manifest) 重新锁定旧镜像版本"
        )
    if timeout <= 0:
        raise SafetyGuardError(f"--timeout 必须为正整数, 当前值: {timeout}")
    if image_tag:
        validate_image_tag(image_tag)
    if receipt_out is not None:
        reject_symlinks(receipt_out)
    if build_manifest is not None:
        reject_symlinks(build_manifest)
    if db_migrate_manifest is not None:
        reject_symlinks(db_migrate_manifest)

    is_dry = validate_mutation_flags(
        yes=yes,
        dry_run=dry_run,
        reason=reason,
        action_label=f"cbictl --env {profile['env']} {action}",
    )
    effective_resolve_ip = resolve_ingress_ip(profile)

    env_name = str(profile["env"])
    if scope == "status":
        namespace = str(profile.get("status_namespace") or DEFAULT_STATUS_NAMESPACE)
        default_overlay = repo_root / "deploy" / "k8s" / "namespaces" / "status"
    elif scope == "etl":
        namespace = str(profile.get("etl_namespace") or DEFAULT_ETL_NAMESPACE)
        default_overlay = repo_root / "deploy" / "k8s" / "namespaces" / "bi-etl"
    else:
        namespace = str(profile["namespace"])
        default_overlay = None

    registry = str(profile.get("registry") or DEFAULT_REGISTRY)
    image_prefix = str(profile.get("image_repo_prefix") or DEFAULT_IMAGE_PREFIX)
    profile_strategy = str(profile.get("strategy") or "rolling")
    profile_default_slot = profile.get("default_slot")
    profile_replicas = int(profile.get("replicas") or (3 if env_name == "prod" else 2))
    env_vars: dict[str, str] = dict(profile.get("env_vars") or {})
    known_secrets = extract_known_secrets(env_vars)
    git_sha = detect_git_sha(repo_root)

    # Wire profile["strategy"] & profile["default_slot"] when --to-slot is not explicitly passed.
    resolved_to_slot = to_slot
    if scope == "app" and resolved_to_slot is None and profile_strategy == "blue-green":
        if is_dry:
            resolved_to_slot = str(profile_default_slot or "blue")
        else:
            live_slot = detect_active_slot(profile, known_secrets=known_secrets)
            if action == "deploy":
                resolved_to_slot = str(profile_default_slot or "blue")
            elif live_slot in ("blue", "green"):
                resolved_to_slot = "green" if live_slot == "blue" else "blue"
            else:
                resolved_to_slot = str(profile_default_slot or "blue")

    if default_overlay is None:
        default_overlay_name = f"{env_name}-blue-green" if resolved_to_slot in ("blue", "green") else env_name
        overlay_dir = manifest_dir or (repo_root / "deploy" / "k8s" / "overlays" / default_overlay_name)
    else:
        overlay_dir = manifest_dir or default_overlay

    if action in ("deploy", "upgrade") and not overlay_dir.is_dir():
        raise OperationalError(f"K8s overlay 目录不存在: {overlay_dir}")

    planned_images = _load_latest_build_images(
        home, env_name, registry, image_prefix, image_tag, build_manifest=build_manifest
    )
    pre_checks: list[dict[str, Any]] = []
    post_checks: list[dict[str, Any]] = []

    previous_slot: str | None = None
    target_slot: str = resolved_to_slot or "rolling"
    rollout_strategy: dict[str, Any] = {
        "type": "RollingUpdate",
        "maxUnavailable": 0,
        "maxSurge": 1,
    }

    if scope == "status":
        target_deployments = ["app-base-status-page"]
    elif scope == "etl":
        target_deployments = []
    elif target_slot in ("blue", "green"):
        target_deployments = [f"{dep}-{target_slot}" for dep in WORKLOAD_DEPLOYMENTS]
    else:
        target_deployments = list(WORKLOAD_DEPLOYMENTS)

    if is_dry:
        pre_checks.append(
            {
                "name": "overlay_exists",
                "ok": overlay_dir.is_dir(),
                "detail": str(overlay_dir.relative_to(repo_root)) if overlay_dir.is_relative_to(repo_root) else str(overlay_dir),
            }
        )
        pre_checks.append(
            {
                "name": "zero_downtime_strategy_policy",
                "ok": True,
                "detail": (
                    f"scope={scope}, replicas={profile_replicas}, "
                    f"RollingUpdate maxUnavailable=0 maxSurge=1"
                    + (f" + Blue/Green slot={target_slot}" if target_slot in ("blue", "green") else "")
                ),
            }
        )
        planned_cmds: list[str] = []
        if action in ("deploy", "upgrade"):
            if scope == "app":
                planned_cmds.append(
                    "db pre-migration: pg_dump --format=custom snapshot -> verify control.schema_migrations sha256 -> apply db/migrations/*.sql"
                )
            planned_cmds.append(
                f"kubectl -n {namespace} apply -k <staged:{overlay_dir.name}> (single atomic revision, replicas={profile_replicas})"
            )
            for dep in target_deployments:
                planned_cmds.append(f"kubectl -n {namespace} rollout status deployment/{dep} --timeout={timeout}s")
            if target_slot in ("blue", "green"):
                for svc_name in WORKLOAD_DEPLOYMENTS:
                    planned_cmds.append(
                        f"kubectl -n {namespace} patch service/{svc_name} --type=merge -p '{{\"spec\":{{\"selector\":{{\"app.kubernetes.io/slot\":\"{target_slot}\"}}}}}}'"
                    )
        else:
            if scope == "app":
                planned_cmds.append(
                    "db safety: preserve Expand-Contract schema (application/slot rollback ONLY; no pg_restore)"
                )
            if target_slot in ("blue", "green"):
                for dep in target_deployments:
                    planned_cmds.append(f"kubectl -n {namespace} rollout status deployment/{dep} --timeout={timeout}s")
                for svc_name in WORKLOAD_DEPLOYMENTS:
                    planned_cmds.append(
                        f"kubectl -n {namespace} patch service/{svc_name} --type=merge -p '{{\"spec\":{{\"selector\":{{\"app.kubernetes.io/slot\":\"{target_slot}\"}}}}}}'"
                    )
            else:
                for dep in target_deployments:
                    planned_cmds.append(f"kubectl -n {namespace} rollout undo deployment/{dep}")
                    planned_cmds.append(f"kubectl -n {namespace} rollout status deployment/{dep} --timeout={timeout}s")

        from db_ops import load_repo_migrations

        repo_migs = load_repo_migrations(repo_root)
        control_migs = [m for m in repo_migs if m.get("scope", "control") == "control"]
        dry_db_ver = (
            control_migs[-1]["version"]
            if control_migs
            else (repo_migs[-1]["version"] if repo_migs else None)
        )

        return build_deployment_receipt(
            env=env_name,
            namespace=namespace,
            action=action,
            dry_run=True,
            reason=(reason or "").strip() or "dry-run preview",
            slot=target_slot,
            previous_slot=previous_slot,
            git_sha=git_sha,
            registry=registry,
            images=planned_images,
            rollout_strategy=rollout_strategy,
            pre_checks=pre_checks,
            post_checks=[],
            outcome="dry_run",
            db_schema_version=dry_db_ver,
            pre_migration_backup_id=backup_id,
            known_secrets=known_secrets,
            extra={"scope": scope, "replicas": profile_replicas, "planned_commands": planned_cmds, "overlay": str(overlay_dir)},
        )

    # Live execution path (--yes AND non-empty --reason verified above)
    rollback_mode: str | None = None
    scaled_down_slot: str | None = None
    latest_receipt = _load_latest_deployment_receipt(home, env_name, scope=scope) if action == "rollback" else None
    latest_details = (latest_receipt.get("details") or {}) if isinstance(latest_receipt, dict) else {}
    latest_failed_same_scope = (
        isinstance(latest_receipt, dict)
        and latest_receipt.get("action") in ("deploy", "upgrade")
        and latest_receipt.get("outcome") == "failed"
        and str(latest_details.get("scope") or "app") == scope
    )

    if scope == "app":
        previous_slot = detect_active_slot(profile, known_secrets=known_secrets)
        if previous_slot.startswith("split:"):
            raise OperationalError(f"检测到 api/web Service 槽位分裂 ({previous_slot}), 请先显式指定 --to-slot 修复")
        if action == "rollback":
            prev_apply_executed = latest_details.get("apply_executed") if latest_failed_same_scope else None
            prev_cutover_completed = latest_details.get("cutover_completed") if latest_failed_same_scope else None
            failed_target_slot = latest_receipt.get("slot") if latest_failed_same_scope else None

            if (
                latest_failed_same_scope
                and prev_apply_executed is False
                and to_slot is None
            ):
                # Upgrade/deploy failed before `kubectl apply -k` ran (e.g., DB migration or pre-check).
                # Keep live traffic & workloads untouched rather than flipping slots or undoing healthy v(N).
                rollback_mode = "noop_pre_apply_failure"
                if previous_slot in ("blue", "green"):
                    target_slot = previous_slot
                    target_deployments = [f"{dep}-{previous_slot}" for dep in WORKLOAD_DEPLOYMENTS]
                else:
                    target_slot = "rolling"
                    target_deployments = list(WORKLOAD_DEPLOYMENTS)
            elif (
                latest_failed_same_scope
                and prev_apply_executed is True
                and prev_cutover_completed is False
                and previous_slot in ("blue", "green", "rolling")
                and failed_target_slot in ("blue", "green")
                and failed_target_slot != previous_slot
                and (to_slot is None or to_slot == previous_slot)
            ):
                # Blue/Green (or Live Rolling -> Blue/Green) standby rollout failed BEFORE Service cutover:
                # live Services still point to healthy `previous_slot`. Scale down the failed standby slot
                # instead of flipping Services onto it or running `rollout undo` on untouched Rolling pods!
                rollback_mode = "standby_cleanup_pre_cutover"
                scaled_down_slot = str(failed_target_slot)
                target_slot = previous_slot
                if previous_slot in ("blue", "green"):
                    target_deployments = [f"{dep}-{previous_slot}" for dep in WORKLOAD_DEPLOYMENTS]
                else:
                    target_deployments = list(WORKLOAD_DEPLOYMENTS)
            elif resolved_to_slot is None and previous_slot in ("blue", "green"):
                target_slot = "green" if previous_slot == "blue" else "blue"
                target_deployments = [f"{dep}-{target_slot}" for dep in WORKLOAD_DEPLOYMENTS]
                rollback_mode = "slot_cutover"
            elif target_slot in ("blue", "green"):
                rollback_mode = "slot_cutover"
            else:
                rollback_mode = "rollout_undo"

        pre_checks.append(
            {
                "name": "namespace_allowlist",
                "ok": namespace in (profile.get("allowed_namespaces") or [namespace]),
                "detail": namespace,
            }
        )
        if not pre_checks[-1]["ok"]:
            raise SafetyGuardError(f"命名空间 {namespace!r} 不在允许列表内")
    elif action == "rollback":
        if latest_failed_same_scope and latest_details.get("apply_executed") is False:
            rollback_mode = "noop_pre_apply_failure"
        else:
            rollback_mode = "rollout_undo"

    for dep_name in target_deployments:
        dep_obj = run_kubectl_json(
            profile,
            ["get", "deployment", dep_name],
            namespace=namespace,
            allow_not_found=True,
            known_secrets=known_secrets,
        )
        if dep_obj:
            strat = _extract_deployment_strategy(dep_obj)
            ok = _is_zero_downtime_rolling(strat)
            pre_checks.append(
                {
                    "name": f"strategy:{dep_name}",
                    "ok": ok,
                    "detail": json.dumps(strat, ensure_ascii=False),
                }
            )
            if not ok:
                raise OperationalError(
                    f"Deployment/{dep_name} 未配置零中断 RollingUpdate (要求 maxUnavailable=0, maxSurge>=1): {strat}"
                )
            rollout_strategy = strat

    audit_reason = (reason or "").strip()
    outcome = "succeeded"
    error_message: str | None = None
    db_schema_version: str | None = None
    pre_migration_backup_id: str | None = None
    apply_executed = False
    cutover_completed = False

    try:
        if action in ("deploy", "upgrade"):
            if scope == "app":
                from db_ops import load_repo_migrations, run_db_migrate

                if db_migrate_manifest is not None:
                    dm_path = reject_symlinks(db_migrate_manifest)
                    if not dm_path.is_file():
                        raise OperationalError(f"数据库迁移回执文件不存在: {dm_path}")
                    dm_data = json.loads(dm_path.read_text(encoding="utf-8"))
                    if not dm_data.get("checksum_verified") or not dm_data.get("pre_migration_backup_id"):
                        raise OperationalError("数据库迁移回执缺少 checksum_verified 或 pre_migration_backup_id")
                    db_schema_version = str(dm_data.get("db_schema_version") or "")
                    pre_migration_backup_id = str(dm_data.get("pre_migration_backup_id"))
                    pre_checks.append(
                        {
                            "name": "db_migration_manifest",
                            "ok": True,
                            "detail": f"schema={db_schema_version}, backup={pre_migration_backup_id}",
                        }
                    )
                else:
                    # Mandatory pre-migration pg_dump --format=custom + control.schema_migrations checksum & apply!
                    mig_res = run_db_migrate(
                        repo_root=repo_root,
                        home=home,
                        profile=profile,
                        existing_backup_id=backup_id,
                        backup_dir=backup_dir,
                        yes=True,
                        dry_run=False,
                        reason=f"{action} pre-deploy db migrate: {audit_reason}",
                    )
                    db_schema_version = str(mig_res.get("db_schema_version") or "")
                    pre_migration_backup_id = str(mig_res.get("pre_migration_backup_id") or "")
                    pre_checks.append(
                        {
                            "name": "db_pre_migration_backup_and_migrate",
                            "ok": True,
                            "detail": f"schema={db_schema_version}, backup={pre_migration_backup_id}",
                        }
                    )
            else:
                from db_ops import load_repo_migrations

                repo_migs = load_repo_migrations(repo_root)
                control_migs = [m for m in repo_migs if m.get("scope", "control") == "control"]
                db_schema_version = (
                    control_migs[-1]["version"]
                    if control_migs
                    else (repo_migs[-1]["version"] if repo_migs else None)
                )

            # Only seed Service selector during apply on first-time uninitialized bootstrap.
            # Live Rolling -> Blue/Green transitions keep existing Service selector untouched until rollout status succeeds!
            bootstrap_slot = (
                scope == "app"
                and target_slot in ("blue", "green")
                and previous_slot == "uninitialized"
            )
            with tempfile.TemporaryDirectory(prefix="cbictl-stage-") as raw_stage:
                stage_dir = _write_staged_kustomization(
                    Path(raw_stage),
                    repo_root=repo_root,
                    overlay_dir=overlay_dir,
                    namespace=namespace,
                    planned_images=planned_images,
                    replicas=profile_replicas,
                    target_slot=target_slot,
                    bootstrap_slot_selector=bootstrap_slot,
                    scope=scope,
                )
                apply_executed = True
                run_kubectl(
                    profile,
                    ["apply", "-k", str(stage_dir)],
                    namespace=namespace,
                    timeout=timeout,
                    known_secrets=known_secrets,
                )

            for dep_name in target_deployments:
                run_kubectl(
                    profile,
                    ["rollout", "status", f"deployment/{dep_name}", f"--timeout={timeout}s"],
                    namespace=namespace,
                    timeout=timeout + 15,
                    known_secrets=known_secrets,
                )
                post_checks.append({"name": f"rollout_ready:{dep_name}", "ok": True})

            if scope == "app" and target_slot in ("blue", "green"):
                _patch_services_atomically(
                    profile,
                    namespace,
                    target_slot=target_slot,
                    previous_slot=previous_slot,
                    known_secrets=known_secrets,
                )
                cutover_completed = True
                for svc_name in WORKLOAD_DEPLOYMENTS:
                    post_checks.append({"name": f"slot_cutover:{svc_name}", "ok": True, "detail": target_slot})
            else:
                cutover_completed = True
        else:
            # rollback: application version / Blue-Green traffic slot ONLY (NEVER drop tables or run pg_restore!)
            from db_ops import load_repo_migrations

            repo_migs = load_repo_migrations(repo_root)
            control_migs = [m for m in repo_migs if m.get("scope", "control") == "control"]
            db_schema_version = (
                control_migs[-1]["version"]
                if control_migs
                else (repo_migs[-1]["version"] if repo_migs else None)
            )
            pre_checks.append(
                {
                    "name": "db_schema_preserved_expand_contract",
                    "ok": True,
                    "detail": "application/slot rollback only; database untouched",
                }
            )
            if rollback_mode == "noop_pre_apply_failure":
                for dep_name in target_deployments:
                    run_kubectl(
                        profile,
                        ["rollout", "status", f"deployment/{dep_name}", f"--timeout={timeout}s"],
                        namespace=namespace,
                        timeout=timeout + 15,
                        known_secrets=known_secrets,
                    )
                    post_checks.append(
                        {
                            "name": f"pre_apply_rollback_verified:{dep_name}",
                            "ok": True,
                            "detail": "skipped undo/cutover because previous upgrade failed before apply",
                        }
                    )
            elif rollback_mode == "standby_cleanup_pre_cutover" and scaled_down_slot in ("blue", "green"):
                for dep_base in WORKLOAD_DEPLOYMENTS:
                    standby_dep = f"{dep_base}-{scaled_down_slot}"
                    run_kubectl(
                        profile,
                        ["scale", f"deployment/{standby_dep}", "--replicas=0"],
                        namespace=namespace,
                        timeout=60,
                        known_secrets=known_secrets,
                    )
                    post_checks.append(
                        {
                            "name": f"standby_scaled_down:{standby_dep}",
                            "ok": True,
                            "detail": f"scaled failed pre-cutover standby slot {scaled_down_slot} to 0",
                        }
                    )
                for dep_name in target_deployments:
                    run_kubectl(
                        profile,
                        ["rollout", "status", f"deployment/{dep_name}", f"--timeout={timeout}s"],
                        namespace=namespace,
                        timeout=timeout + 15,
                        known_secrets=known_secrets,
                    )
                    post_checks.append({"name": f"active_slot_verified:{dep_name}", "ok": True, "detail": target_slot})
            elif scope == "app" and target_slot in ("blue", "green"):
                for dep_name in target_deployments:
                    run_kubectl(
                        profile,
                        ["rollout", "status", f"deployment/{dep_name}", f"--timeout={timeout}s"],
                        namespace=namespace,
                        timeout=timeout + 15,
                        known_secrets=known_secrets,
                    )
                    post_checks.append({"name": f"slot_ready:{dep_name}", "ok": True, "detail": target_slot})
                _patch_services_atomically(
                    profile,
                    namespace,
                    target_slot=target_slot,
                    previous_slot=previous_slot,
                    known_secrets=known_secrets,
                )
                cutover_completed = True
                for svc_name in WORKLOAD_DEPLOYMENTS:
                    post_checks.append({"name": f"slot_rollback:{svc_name}", "ok": True, "detail": target_slot})
            else:
                for dep_name in target_deployments:
                    run_kubectl(
                        profile,
                        ["rollout", "undo", f"deployment/{dep_name}"],
                        namespace=namespace,
                        timeout=60,
                        known_secrets=known_secrets,
                    )
                    run_kubectl(
                        profile,
                        ["rollout", "status", f"deployment/{dep_name}", f"--timeout={timeout}s"],
                        namespace=namespace,
                        timeout=timeout + 15,
                        known_secrets=known_secrets,
                    )
                    post_checks.append({"name": f"rollout_undo_ready:{dep_name}", "ok": True})
                cutover_completed = True

        if scope == "app":
            api_base = (profile.get("api_base_url") or "").rstrip("/")
            if api_base:
                probe = _probe_http_simple(
                    f"{api_base}/readyz",
                    resolve_ip=effective_resolve_ip,
                )
                post_checks.append({"name": "http_readyz", **probe})
                if not probe["ok"]:
                    raise OperationalError(f"发布后 /readyz 探测失败: {probe}")

    except Exception as exc:
        outcome = "failed"
        error_message = redact_text(str(exc), known_secrets)

    live_images = []
    try:
        live_images = _collect_live_image_digests(
            profile,
            namespace,
            active_slot=target_slot if target_slot in ("blue", "green") else None,
            known_secrets=known_secrets,
        )
    except Exception:
        live_images = []

    final_images = live_images or planned_images
    receipt = build_deployment_receipt(
        env=env_name,
        namespace=namespace,
        action=action,
        dry_run=False,
        reason=audit_reason,
        slot=target_slot,
        previous_slot=previous_slot,
        git_sha=git_sha,
        registry=registry,
        images=final_images,
        rollout_strategy=rollout_strategy,
        pre_checks=pre_checks,
        post_checks=post_checks,
        outcome=outcome,
        db_schema_version=db_schema_version,
        pre_migration_backup_id=pre_migration_backup_id,
        known_secrets=known_secrets,
        extra={
            "scope": scope,
            "replicas": profile_replicas,
            "db_rollback_performed": False,
            "apply_executed": apply_executed,
            "cutover_completed": cutover_completed,
            **({"rollback_mode": rollback_mode} if rollback_mode else {}),
            **({"scaled_down_slot": scaled_down_slot} if scaled_down_slot else {}),
            **({"rollout_undo_skipped": True} if rollback_mode == "noop_pre_apply_failure" else {}),
            **({"error": error_message} if error_message else {}),
        },
    )
    written_path = write_deployment_receipt(home, receipt, receipt_out=receipt_out)
    receipt["receipt_path"] = str(written_path)

    if outcome != "succeeded":
        raise OperationalError(f"{action} 失败 (回执已写入 {written_path}): {error_message}")
    return receipt
