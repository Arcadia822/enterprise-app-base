"""Read-only cluster status inspection and end-to-end verification for cbictl."""

from __future__ import annotations

import json
import re
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any

from k8s import (
    DIGEST_IN_IMAGE_RE,
    detect_active_slot,
    run_kubectl_json,
)
from profile import (
    DEFAULT_ETL_NAMESPACE,
    DEFAULT_REGISTRY,
    DEFAULT_STATUS_NAMESPACE,
    reject_symlinks,
    resolve_home,
)
from redact import extract_known_secrets, parse_dsn_safe, redact_mapping

DIGEST_FULL_RE = re.compile(r"^sha256:[0-9a-f]{64}$")


def _http_probe(
    url: str,
    *,
    method: str = "GET",
    timeout: float = 5.0,
    headers: dict[str, str] | None = None,
) -> dict[str, Any]:
    req_headers = {"Accept": "application/json, text/html;q=0.9, */*;q=0.8"}
    if headers:
        req_headers.update(headers)
    req = urllib.request.Request(url, method=method, headers=req_headers)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read(65536).decode("utf-8", errors="replace") if method != "HEAD" else ""
            body_json: dict[str, Any] | None = None
            if raw.strip().startswith("{"):
                try:
                    parsed = json.loads(raw)
                    if isinstance(parsed, dict):
                        body_json = parsed
                except json.JSONDecodeError:
                    body_json = None
            return {
                "ok": 200 <= resp.status < 300,
                "http_status": resp.status,
                "url": url,
                "headers": {k.lower(): v for k, v in resp.headers.items()},
                "body_json": body_json,
                "error": None,
            }
    except urllib.error.HTTPError as exc:
        return {
            "ok": False,
            "http_status": exc.code,
            "url": url,
            "headers": {k.lower(): v for k, v in (exc.headers.items() if exc.headers else [])},
            "body_json": None,
            "error": f"HTTP {exc.code}",
        }
    except (urllib.error.URLError, TimeoutError, OSError) as exc:
        return {
            "ok": False,
            "http_status": None,
            "url": url,
            "headers": {},
            "body_json": None,
            "error": str(exc),
        }


def _summarize_deployments(items: list[dict[str, Any]]) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    for dep in items:
        if not isinstance(dep, dict):
            continue
        meta = dep.get("metadata") or {}
        spec = dep.get("spec") or {}
        status = dep.get("status") or {}
        strategy = spec.get("strategy") or {}
        containers = ((spec.get("template") or {}).get("spec") or {}).get("containers") or []
        images = [str(c.get("image") or "") for c in containers if isinstance(c, dict)]
        out.append(
            {
                "name": meta.get("name"),
                "namespace": meta.get("namespace"),
                "slot": (meta.get("labels") or {}).get("app.kubernetes.io/slot"),
                "desired": spec.get("replicas", 0),
                "ready": status.get("readyReplicas", 0),
                "available": status.get("availableReplicas", 0),
                "strategy": strategy.get("type", "RollingUpdate"),
                "rolling_update": strategy.get("rollingUpdate"),
                "images": images,
            }
        )
    return out


def _summarize_ingresses(items: list[dict[str, Any]]) -> list[dict[str, Any]]:
    routes: list[dict[str, Any]] = []
    for ing in items:
        if not isinstance(ing, dict):
            continue
        meta = ing.get("metadata") or {}
        spec = ing.get("spec") or {}
        tls_hosts = [
            h
            for tls in (spec.get("tls") or [])
            if isinstance(tls, dict)
            for h in (tls.get("hosts") or [])
        ]
        for rule in spec.get("rules") or []:
            if not isinstance(rule, dict):
                continue
            host = rule.get("host") or "*"
            paths = [
                {
                    "path": p.get("path", "/"),
                    "service": ((p.get("backend") or {}).get("service") or {}).get("name"),
                }
                for p in ((rule.get("http") or {}).get("paths") or [])
                if isinstance(p, dict)
            ]
            routes.append(
                {
                    "name": meta.get("name"),
                    "host": host,
                    "tls": host in tls_hosts,
                    "paths": paths,
                }
            )
    return routes


def _resolve_glitchtip_dsn(profile: dict[str, Any]) -> str:
    env_vars = profile.get("env_vars") or {}
    for key in ("CBI_GLITCHTIP_DSN", "GLITCHTIP_DSN", "SENTRY_DSN"):
        val = str(env_vars.get(key) or "").strip()
        if val:
            return val
    return ""


def _probe_victoriametrics(vm_url: str | None) -> dict[str, Any]:
    if not vm_url:
        return {"configured": False, "reachable": False, "http_status": None, "url": None}
    base = vm_url.rstrip("/")
    res = _http_probe(f"{base}/health")
    if not res["ok"] and res["http_status"] == 404:
        res = _http_probe(f"{base}/-/healthy")
    return {
        "configured": True,
        "reachable": res["ok"],
        "http_status": res["http_status"],
        "url": base,
        **({"error": res["error"]} if res["error"] else {}),
    }


def _probe_glitchtip(profile: dict[str, Any]) -> dict[str, Any]:
    dsn = _resolve_glitchtip_dsn(profile)
    info = parse_dsn_safe(dsn)
    if not info.get("configured"):
        return {"configured": False, "reachable": False, "host": None, "http_status": None}
    if not info.get("valid") or not info.get("health_url"):
        return {"configured": True, "valid": False, "reachable": False, "host": None, "http_status": None}
    res = _http_probe(str(info["health_url"]))
    return {
        "configured": True,
        "valid": True,
        "host": info["host"],
        "project_id": info.get("project_id"),
        "reachable": res["ok"],
        "http_status": res["http_status"],
        **({"error": res["error"]} if res["error"] else {}),
    }


def _probe_statuspage(statuspage_url: str | None) -> dict[str, Any]:
    if not statuspage_url:
        return {"configured": False, "reachable": False, "http_status": None, "url": None}
    base = statuspage_url.rstrip("/")
    res = _http_probe(f"{base}/healthz")
    if not res["ok"] and res["http_status"] == 404:
        res = _http_probe(f"{base}/")
    return {
        "configured": True,
        "reachable": res["ok"],
        "http_status": res["http_status"],
        "url": base,
        **({"error": res["error"]} if res["error"] else {}),
    }


def run_status(profile: dict[str, Any]) -> dict[str, Any]:
    """Read-only cluster, ingress, ETL, StatusPage, VictoriaMetrics, and GlitchTip inspection."""
    env_vars: dict[str, str] = dict(profile.get("env_vars") or {})
    known_secrets = extract_known_secrets(env_vars)
    namespace = str(profile["namespace"])
    etl_ns = str(profile.get("etl_namespace") or DEFAULT_ETL_NAMESPACE)
    status_ns = str(profile.get("status_namespace") or DEFAULT_STATUS_NAMESPACE)

    deps_raw = run_kubectl_json(
        profile, ["get", "deployments"], namespace=namespace, allow_not_found=True, known_secrets=known_secrets
    ) or {}
    ings_raw = run_kubectl_json(
        profile, ["get", "ingress"], namespace=namespace, allow_not_found=True, known_secrets=known_secrets
    ) or {}
    pods_raw = run_kubectl_json(
        profile, ["get", "pods"], namespace=namespace, allow_not_found=True, known_secrets=known_secrets
    ) or {}
    etl_raw = run_kubectl_json(
        profile, ["get", "cronjobs"], namespace=etl_ns, allow_not_found=True, known_secrets=known_secrets
    ) or {}
    sp_raw = run_kubectl_json(
        profile, ["get", "deployments"], namespace=status_ns, allow_not_found=True, known_secrets=known_secrets
    ) or {}

    workloads = _summarize_deployments(deps_raw.get("items") or [])
    ingresses = _summarize_ingresses(ings_raw.get("items") or [])
    active_slot = detect_active_slot(profile, known_secrets=known_secrets)

    ready_pods = 0
    total_pods = 0
    for pod in pods_raw.get("items") or []:
        if not isinstance(pod, dict):
            continue
        total_pods += 1
        statuses = (pod.get("status") or {}).get("containerStatuses") or []
        if statuses and all(bool(s.get("ready")) for s in statuses):
            ready_pods += 1

    etl_jobs = [
        {
            "name": (cj.get("metadata") or {}).get("name"),
            "schedule": (cj.get("spec") or {}).get("schedule"),
            "suspend": bool((cj.get("spec") or {}).get("suspend", False)),
            "last_schedule_time": (cj.get("status") or {}).get("lastScheduleTime"),
        }
        for cj in (etl_raw.get("items") or [])
        if isinstance(cj, dict)
    ]
    status_workloads = _summarize_deployments(sp_raw.get("items") or [])

    vm_health = _probe_victoriametrics(profile.get("victoriametrics_url"))
    glitchtip_health = _probe_glitchtip(profile)
    statuspage_health = _probe_statuspage(profile.get("statuspage_url"))

    # In Blue/Green mode, evaluate primary health on active-slot workloads (standby slot may be scaled down).
    standby_workloads: list[dict[str, Any]] = []
    if active_slot.startswith("split:"):
        all_workloads_ready = False
    elif active_slot in ("blue", "green"):
        slotted = [w for w in workloads if w.get("slot") in ("blue", "green")]
        if slotted:
            active_wl = [w for w in slotted if w.get("slot") == active_slot]
            standby_workloads = [w for w in slotted if w.get("slot") != active_slot]
            all_workloads_ready = bool(active_wl) and all(
                (w.get("desired") or 0) > 0 and (w.get("ready") or 0) >= (w.get("desired") or 0)
                for w in active_wl
            )
        else:
            all_workloads_ready = bool(workloads) and all(
                (w.get("desired") or 0) > 0 and (w.get("ready") or 0) >= (w.get("desired") or 0)
                for w in workloads
            )
    else:
        all_workloads_ready = bool(workloads) and all(
            (w.get("desired") or 0) > 0 and (w.get("ready") or 0) >= (w.get("desired") or 0)
            for w in workloads
        )

    payload = {
        "env": profile["env"],
        "namespace": namespace,
        "context": profile["context"],
        "registry": profile.get("registry", DEFAULT_REGISTRY),
        "active_slot": active_slot,
        "pods": {"ready": ready_pods, "total": total_pods},
        "workloads": workloads,
        **({"standby_workloads": standby_workloads} if standby_workloads else {}),
        "ingresses": ingresses,
        "etl_namespace": {"namespace": etl_ns, "cronjobs": etl_jobs},
        "status_namespace": {"namespace": status_ns, "workloads": status_workloads},
        "observability": {
            "victoriametrics": vm_health,
            "glitchtip": glitchtip_health,
            "statuspage": statuspage_health,
        },
        "healthy": all_workloads_ready,
    }
    return redact_mapping(payload, known_secrets)


def _fetch_registry_digest(registry: str, repo_path: str, tag: str) -> tuple[str | None, str | None]:
    """Query private Docker Registry v2 API for manifest Docker-Content-Digest."""
    scheme = "https" if registry.startswith("https://") else "http"
    host = registry.replace("https://", "").replace("http://", "").rstrip("/")
    url = f"{scheme}://{host}/v2/{repo_path}/manifests/{tag}"
    accept = ", ".join(
        [
            "application/vnd.oci.image.manifest.v1+json",
            "application/vnd.docker.distribution.manifest.v2+json",
            "application/vnd.oci.image.index.v1+json",
            "application/vnd.docker.distribution.manifest.list.v2+json",
        ]
    )
    res = _http_probe(url, method="HEAD", headers={"Accept": accept}, timeout=5.0)
    if res["ok"]:
        digest = res["headers"].get("docker-content-digest")
        if digest and DIGEST_FULL_RE.fullmatch(digest):
            return digest, None
    return None, res.get("error") or f"HTTP {res.get('http_status')}"


def _parse_image_ref(image: str) -> tuple[str, str, str]:
    """Parse '<registry>/<repo>:<tag>' or '<registry>/<repo>@sha256:...' into (registry, repo, tag)."""
    no_digest, _, _ = image.partition("@")
    parts = no_digest.split("/", 1)
    if len(parts) < 2:
        return "", no_digest, "latest"
    reg = parts[0]
    rest = parts[1]
    if ":" in rest:
        repo, tag = rest.rsplit(":", 1)
    else:
        repo, tag = rest, "latest"
    return reg, repo, tag


def _load_expected_digests(
    home: Path,
    env_name: str,
    cli_overrides: list[str],
    *,
    build_manifest: Path | None = None,
) -> dict[str, str]:
    expected: dict[str, str] = {}
    manifest_path = (
        reject_symlinks(build_manifest)
        if build_manifest is not None
        else (resolve_home(home) / "builds" / f"latest-{env_name}.json")
    )
    if manifest_path.is_file() and not manifest_path.is_symlink():
        try:
            data = json.loads(manifest_path.read_text(encoding="utf-8"))
            for item in data.get("components") or []:
                if isinstance(item, dict) and item.get("component") and item.get("digest"):
                    expected[str(item["component"])] = str(item["digest"])
        except (OSError, json.JSONDecodeError):
            pass

    for entry in cli_overrides:
        if "=" not in entry:
            raise ValueError(f"--expected-digest 格式必须为 component=sha256:..., 当前值: {entry!r}")
        comp, _, digest = entry.partition("=")
        comp = comp.strip()
        digest = digest.strip()
        if not DIGEST_FULL_RE.fullmatch(digest):
            raise ValueError(f"非法 sha256 摘要: {digest!r}")
        expected[comp] = digest
    return expected


def run_verify(
    *,
    home: Path,
    profile: dict[str, Any],
    expected_digests_cli: list[str] | None = None,
    build_manifest: Path | None = None,
    harbor_verify: bool = False,
    harbor_registry: str = "registry.example.internal/app-base",
    harbor_project_id: int = 1,
    ca_file: str = "",
) -> dict[str, Any]:
    """End-to-end health probe (/api/health, /api/status, web, StatusPage) + private registry digest parity."""
    env_vars: dict[str, str] = dict(profile.get("env_vars") or {})
    known_secrets = extract_known_secrets(env_vars)
    namespace = str(profile["namespace"])
    registry = str(profile.get("registry") or DEFAULT_REGISTRY).rstrip("/")
    api_base = (profile.get("api_base_url") or profile.get("app_base_url") or "").rstrip("/")
    web_base = (profile.get("app_base_url") or "").rstrip("/")
    statuspage_base = (profile.get("statuspage_url") or "").rstrip("/")

    checks: list[dict[str, Any]] = []

    # 1. API health (/api/health with /healthz fallback) + /api/status
    if api_base:
        api_health = _http_probe(f"{api_base}/api/health")
        health_endpoint = "/api/health"
        if not api_health["ok"] and api_health["http_status"] == 404:
            api_health = _http_probe(f"{api_base}/healthz")
            health_endpoint = "/healthz"
        checks.append(
            {
                "name": "api_health",
                "endpoint": health_endpoint,
                "ok": api_health["ok"],
                "http_status": api_health["http_status"],
                **({"error": api_health["error"]} if api_health["error"] else {}),
            }
        )

        api_status = _http_probe(f"{api_base}/api/status")
        status_json = api_status.get("body_json") or {}
        status_ok = api_status["ok"] and (
            status_json.get("ok") is True or status_json.get("status") == "ok" or bool(status_json.get("overallStatus"))
        )
        checks.append(
            {
                "name": "api_status",
                "endpoint": "/api/status",
                "ok": status_ok,
                "http_status": api_status["http_status"],
                "overall_status": status_json.get("overallStatus") or status_json.get("status"),
                **({"error": api_status["error"]} if api_status["error"] else {}),
            }
        )
    else:
        checks.append({"name": "api_health", "ok": False, "error": "CBI_API_BASE_URL / CBI_APP_BASE_URL 未配置"})
        checks.append({"name": "api_status", "ok": False, "error": "CBI_API_BASE_URL / CBI_APP_BASE_URL 未配置"})

    # 2. Web readiness
    if web_base:
        web_res = _http_probe(f"{web_base}/")
        checks.append(
            {
                "name": "web_readiness",
                "endpoint": "/",
                "ok": web_res["ok"],
                "http_status": web_res["http_status"],
                **({"error": web_res["error"]} if web_res["error"] else {}),
            }
        )
    else:
        checks.append({"name": "web_readiness", "ok": False, "error": "CBI_APP_BASE_URL 未配置"})

    # 3. StatusPage availability
    if statuspage_base:
        sp_probe = _probe_statuspage(statuspage_base)
        checks.append(
            {
                "name": "statuspage_availability",
                "ok": bool(sp_probe["reachable"]),
                "http_status": sp_probe["http_status"],
                **({"error": sp_probe["error"]} if sp_probe.get("error") else {}),
            }
        )
    else:
        checks.append({"name": "statuspage_availability", "ok": False, "error": "CBI_STATUSPAGE_URL 未配置"})

    # 4. Slot consistency & private registry digest parity against active-slot deployed pods
    active_slot = detect_active_slot(profile, known_secrets=known_secrets)
    if active_slot.startswith("split:"):
        checks.append(
            {
                "name": "slot_consistency",
                "ok": False,
                "error": f"api/web Service 槽位不一致 ({active_slot})",
            }
        )

    expected_map = _load_expected_digests(
        home, str(profile["env"]), expected_digests_cli or [], build_manifest=build_manifest
    )
    pods_raw = run_kubectl_json(
        profile, ["get", "pods"], namespace=namespace, allow_not_found=True, known_secrets=known_secrets
    ) or {}
    all_pods = [p for p in (pods_raw.get("items") or []) if isinstance(p, dict)]

    # In Blue/Green mode, verify ONLY active-slot pods (standby slot keeps previous digest for instant rollback).
    if active_slot in ("blue", "green"):
        slotted_pods = [
            p for p in all_pods if ((p.get("metadata") or {}).get("labels") or {}).get("app.kubernetes.io/slot") in ("blue", "green")
        ]
        if slotted_pods:
            pod_items = [
                p for p in slotted_pods
                if ((p.get("metadata") or {}).get("labels") or {}).get("app.kubernetes.io/slot") == active_slot
            ]
        else:
            pod_items = all_pods
    else:
        pod_items = all_pods

    digest_checks: list[dict[str, Any]] = []
    if not pod_items:
        digest_checks.append(
            {
                "name": "registry_digest_parity",
                "ok": False,
                "error": f"命名空间 {namespace} (slot={active_slot}) 中未发现运行中的 Pod",
            }
        )
    else:
        for pod in pod_items:
            pod_name = (pod.get("metadata") or {}).get("name", "unknown")
            labels = (pod.get("metadata") or {}).get("labels") or {}
            comp = labels.get("app.kubernetes.io/component") or labels.get("app.kubernetes.io/name") or pod_name
            for st in (pod.get("status") or {}).get("containerStatuses") or []:
                image = str(st.get("image") or "")
                image_id = str(st.get("imageID") or "")
                m = DIGEST_IN_IMAGE_RE.search(image_id) or DIGEST_IN_IMAGE_RE.search(image)
                pod_digest = m.group(1) if m else None
                pod_reg, repo_path, tag = _parse_image_ref(image)
                registry_host = registry.replace("https://", "").replace("http://", "")
                from_private_registry = pod_reg == registry_host

                expected_digest = expected_map.get(comp)
                digest_source = "expected_manifest"
                reg_err: str | None = None
                if not expected_digest and from_private_registry:
                    expected_digest, reg_err = _fetch_registry_digest(registry, repo_path, tag)
                    digest_source = "private_registry_v2"

                parity_ok = (
                    from_private_registry
                    and pod_digest is not None
                    and expected_digest is not None
                    and pod_digest == expected_digest
                )
                entry: dict[str, Any] = {
                    "name": f"digest_parity:{pod_name}:{st.get('name', 'main')}",
                    "component": comp,
                    "slot": labels.get("app.kubernetes.io/slot") or active_slot,
                    "image": image,
                    "from_private_registry": from_private_registry,
                    "pod_digest": pod_digest,
                    "expected_digest": expected_digest,
                    "digest_source": digest_source,
                    "ok": parity_ok,
                }
                if not from_private_registry:
                    entry["error"] = f"镜像未使用私有仓库 {registry_host}: {image}"
                elif pod_digest is None:
                    entry["error"] = "Pod imageID 缺少 sha256 摘要"
                elif expected_digest is None:
                    entry["error"] = f"无法从私有仓库或构建清单获取预期摘要: {reg_err or 'missing'}"
                elif pod_digest != expected_digest:
                    entry["error"] = f"摘要不一致 (pod={pod_digest}, expected={expected_digest})"
                digest_checks.append(entry)

                if harbor_verify:
                    from release_ops import RegistryV2Client, _resolve_registry_creds

                    h_user, h_pwd = _resolve_registry_creds(is_harbor=True)
                    h_client = RegistryV2Client(harbor_registry, username=h_user, password=h_pwd, ca_file=ca_file)
                    h_repo = f"{h_client.prefix}/{comp}" if h_client.prefix else f"app-base/{comp}"
                    h_status, h_digest, _ = h_client.head_manifest(h_repo, tag)
                    h_ok = h_status == 200 and h_digest is not None and h_digest == pod_digest
                    h_entry: dict[str, Any] = {
                        "name": f"harbor_digest_parity:{pod_name}:{st.get('name', 'main')}",
                        "component": comp,
                        "harbor_registry": harbor_registry,
                        "harbor_project_id": harbor_project_id,
                        "harbor_digest": h_digest,
                        "pod_digest": pod_digest,
                        "ok": h_ok,
                    }
                    if not h_ok:
                        h_entry["error"] = (
                            f"Harbor ({harbor_registry}, project_id={harbor_project_id}) 摘要校验失败: "
                            f"status={h_status}, harbor={h_digest}, pod={pod_digest}"
                        )
                    digest_checks.append(h_entry)

    checks.extend(digest_checks)
    all_ok = all(bool(c.get("ok")) for c in checks)
    payload = {
        "env": profile["env"],
        "namespace": namespace,
        "active_slot": active_slot,
        "registry": registry,
        "ok": all_ok,
        "checks": checks,
    }
    return redact_mapping(payload, known_secrets)
