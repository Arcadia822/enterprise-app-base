"""Read-only cluster status inspection and end-to-end verification for cbictl."""

from __future__ import annotations

import json
import re
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any

from k8s import (
    DIGEST_IN_IMAGE_RE,
    OperationalError,
    detect_active_slot,
    is_database_pod,
    open_http_request,
    resolve_ingress_ip,
    run_kubectl_json,
    validate_ca_file,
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
    resolve_ip: str | None = None,
    ca_file: str = "",
    bypass_proxy: bool = False,
) -> dict[str, Any]:
    req_headers = {"Accept": "application/json, text/html;q=0.9, */*;q=0.8"}
    if headers:
        req_headers.update(headers)
    req = urllib.request.Request(url, method=method, headers=req_headers)
    try:
        with open_http_request(
            req, timeout=timeout, resolve_ip=resolve_ip, ca_file=ca_file, bypass_proxy=bypass_proxy
        ) as resp:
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


def _probe_victoriametrics(vm_url: str | None, *, ca_file: str = "") -> dict[str, Any]:
    if not vm_url:
        return {"configured": False, "reachable": False, "http_status": None, "url": None}
    base = vm_url.rstrip("/")
    res = _http_probe(f"{base}/health", ca_file=ca_file)
    if not res["ok"] and res["http_status"] == 404:
        res = _http_probe(f"{base}/-/healthy", ca_file=ca_file)
    return {
        "configured": True,
        "reachable": res["ok"],
        "http_status": res["http_status"],
        "url": base,
        **({"error": res["error"]} if res["error"] else {}),
    }


def _probe_glitchtip(profile: dict[str, Any], *, ca_file: str = "") -> dict[str, Any]:
    dsn = _resolve_glitchtip_dsn(profile)
    info = parse_dsn_safe(dsn)
    if not info.get("configured"):
        return {"configured": False, "reachable": False, "host": None, "http_status": None}
    if not info.get("valid") or not info.get("health_url"):
        return {"configured": True, "valid": False, "reachable": False, "host": None, "http_status": None}
    res = _http_probe(str(info["health_url"]), ca_file=ca_file)
    return {
        "configured": True,
        "valid": True,
        "host": info["host"],
        "project_id": info.get("project_id"),
        "reachable": res["ok"],
        "http_status": res["http_status"],
        **({"error": res["error"]} if res["error"] else {}),
    }


def _probe_statuspage_nodeport(
    statuspage_url: str,
    *,
    profile: dict[str, Any],
    resolve_ip: str | None,
    known_secrets: list[str],
) -> dict[str, Any] | None:
    parsed = urllib.parse.urlsplit(statuspage_url)
    if parsed.scheme.lower() != "http" or not parsed.hostname:
        return None
    try:
        svc = run_kubectl_json(
            profile,
            ["get", "service", "traefik"],
            namespace="kube-system",
            allow_not_found=True,
            known_secrets=known_secrets,
        )
    except OperationalError:
        return None
    if not isinstance(svc, dict):
        return None
    node_port = None
    for port in ((svc.get("spec") or {}).get("ports") or []):
        if isinstance(port, dict) and int(port.get("port") or 0) == 80 and port.get("nodePort"):
            node_port = int(port["nodePort"])
            break
    if not node_port:
        return None
    hosts: list[str] = []
    if resolve_ip:
        hosts.append(resolve_ip)
    lb = (svc.get("status") or {}).get("loadBalancer") or {}
    for ing in lb.get("ingress") or []:
        if not isinstance(ing, dict):
            continue
        host = str(ing.get("ip") or ing.get("hostname") or "").strip()
        if host and host not in hosts:
            hosts.append(host)
    host_header = parsed.hostname + (f":{parsed.port}" if parsed.port and parsed.port != 80 else "")
    for host in hosts:
        base = f"http://{host}:{node_port}"
        probe = _http_probe(
            f"{base}/healthz",
            headers={"Host": host_header},
            bypass_proxy=True,
        )
        if not probe["ok"] and probe["http_status"] == 404:
            probe = _http_probe(f"{base}/", headers={"Host": host_header}, bypass_proxy=True)
        if probe["ok"]:
            return {
                "configured": True,
                "reachable": True,
                "http_status": probe["http_status"],
                "url": statuspage_url.rstrip("/"),
                "via": base,
                "error": None,
            }
    return None


def _probe_statuspage(
    statuspage_url: str | None,
    *,
    resolve_ip: str | None = None,
    ca_file: str = "",
    profile: dict[str, Any] | None = None,
    known_secrets: list[str] | None = None,
) -> dict[str, Any]:
    if not statuspage_url:
        return {"configured": False, "reachable": False, "http_status": None, "url": None}
    base = statuspage_url.rstrip("/")
    res = _http_probe(f"{base}/healthz", resolve_ip=resolve_ip, ca_file=ca_file)
    if not res["ok"] and res["http_status"] == 404:
        res = _http_probe(f"{base}/", resolve_ip=resolve_ip, ca_file=ca_file)
    if res["ok"]:
        return {
            "configured": True,
            "reachable": True,
            "http_status": res["http_status"],
            "url": base,
            "error": None,
        }
    if profile is not None:
        fallback = _probe_statuspage_nodeport(
            statuspage_url,
            profile=profile,
            resolve_ip=resolve_ip,
            known_secrets=known_secrets or [],
        )
        if fallback is not None:
            return fallback
    return {
        "configured": True,
        "reachable": res["ok"],
        "http_status": res["http_status"],
        "url": base,
        **({"error": res["error"]} if res["error"] else {}),
    }


def _inspect_cnpg_clusters(
    profile: dict[str, Any],
    namespace: str,
    known_secrets: list[str],
) -> dict[str, Any]:
    """Inspect CNPG clusters.postgresql.cnpg.io in namespace; gracefully skip if CRD is absent."""
    try:
        raw = run_kubectl_json(
            profile,
            ["get", "clusters.postgresql.cnpg.io"],
            namespace=namespace,
            allow_not_found=True,
            allow_missing_crd=True,
            known_secrets=known_secrets,
        )
    except OperationalError as exc:
        return {"crd_present": None, "clusters": [], "error": str(exc)}

    if raw is None:
        return {"crd_present": False, "clusters": []}

    clusters: list[dict[str, Any]] = []
    for item in raw.get("items") or []:
        if not isinstance(item, dict):
            continue
        meta = item.get("metadata") or {}
        spec = item.get("spec") or {}
        status = item.get("status") or {}
        desired = int(spec.get("instances") or status.get("instances") or 0)
        ready = int(status.get("readyInstances") or 0)
        current_primary = status.get("currentPrimary") or None
        phase = str(status.get("phase") or "").strip() or None
        phase_ok = phase is None or re.search(r"\bhealthy\b", phase.lower()) is not None
        healthy = desired > 0 and ready >= desired and bool(current_primary) and phase_ok
        clusters.append(
            {
                "name": meta.get("name"),
                "namespace": meta.get("namespace") or namespace,
                "instances": desired,
                "ready_instances": ready,
                "current_primary": current_primary,
                "phase": phase,
                "image": spec.get("imageName"),
                "healthy": healthy,
            }
        )
    return {"crd_present": True, "clusters": clusters}


def _has_cnpg_pods(pods: list[dict[str, Any]]) -> bool:
    for pod in pods:
        labels = (pod.get("metadata") or {}).get("labels") or {}
        if labels.get("cnpg.io/cluster") or labels.get("cnpg.io/jobRole") or labels.get("cnpg.io/poolerName"):
            return True
    return False


def _cnpg_inspection_error_is_blocking(cnpg_info: dict[str, Any], has_cnpg_pods: bool) -> bool:
    err = str(cnpg_info.get("error") or "").strip()
    if not err:
        return False
    if has_cnpg_pods:
        return True
    return "forbidden" not in err.lower()


def _inspect_cluster_ha(
    profile: dict[str, Any],
    known_secrets: list[str],
) -> dict[str, Any]:
    """Inspect kube-system Traefik & CoreDNS HA replica counts (gracefully degraded if inaccessible)."""
    summary: dict[str, Any] = {}
    for name in ("traefik", "coredns"):
        try:
            dep = run_kubectl_json(
                profile,
                ["get", "deployment", name],
                namespace="kube-system",
                allow_not_found=True,
                known_secrets=known_secrets,
            )
        except OperationalError as exc:
            summary[name] = {"present": False, "desired": 0, "ready": 0, "available": 0, "ha_ready": False, "error": str(exc)}
            continue
        if not dep or not isinstance(dep, dict):
            summary[name] = {"present": False, "desired": 0, "ready": 0, "available": 0, "ha_ready": False}
            continue
        spec = dep.get("spec") or {}
        status = dep.get("status") or {}
        desired = int(spec.get("replicas") or 0)
        ready = int(status.get("readyReplicas") or 0)
        available = int(status.get("availableReplicas") or 0)
        summary[name] = {
            "present": True,
            "desired": desired,
            "ready": ready,
            "available": available,
            "ha_ready": desired >= 2 and ready >= desired,
        }
    return summary


def run_status(
    profile: dict[str, Any],
    *,
    resolve_ip: str | None = None,
    ca_file: str = "",
) -> dict[str, Any]:
    """Read-only cluster, ingress, CNPG, cluster-HA, ETL, StatusPage, VictoriaMetrics, and GlitchTip inspection."""
    env_vars: dict[str, str] = dict(profile.get("env_vars") or {})
    known_secrets = extract_known_secrets(env_vars)
    namespace = str(profile["namespace"])
    etl_ns = str(profile.get("etl_namespace") or DEFAULT_ETL_NAMESPACE)
    status_ns = str(profile.get("status_namespace") or DEFAULT_STATUS_NAMESPACE)
    effective_resolve_ip = resolve_ingress_ip(profile, resolve_ip)
    valid_ca_file = validate_ca_file(ca_file)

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

    all_pods = [p for p in (pods_raw.get("items") or []) if isinstance(p, dict)]
    ready_pods = 0
    total_pods = 0
    for pod in all_pods:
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

    vm_health = _probe_victoriametrics(profile.get("victoriametrics_url"), ca_file=valid_ca_file)
    glitchtip_health = _probe_glitchtip(profile, ca_file=valid_ca_file)
    statuspage_health = _probe_statuspage(
        profile.get("statuspage_url"),
        resolve_ip=effective_resolve_ip,
        ca_file=valid_ca_file,
        profile=profile,
        known_secrets=known_secrets,
    )
    cnpg_info = _inspect_cnpg_clusters(profile, namespace, known_secrets)
    cluster_ha = _inspect_cluster_ha(profile, known_secrets)

    # In Blue/Green mode, evaluate primary health on active-slot workloads (standby slot may be scaled down).
    # In Rolling mode, evaluate unslotted workloads while treating desired=0/ready=0 slotted deployments as
    # standby (any non-zero slotted workload leaks into unslotted Service selectors and marks unhealthy).
    standby_workloads: list[dict[str, Any]] = []
    if active_slot.startswith("split:"):
        all_workloads_ready = False
    elif active_slot in ("blue", "green"):
        slotted = [w for w in workloads if w.get("slot") in ("blue", "green")]
        if slotted:
            active_wl = [w for w in slotted if w.get("slot") == active_slot]
            standby_workloads = [w for w in workloads if w not in active_wl]
            all_workloads_ready = bool(active_wl) and all(
                (w.get("desired") or 0) > 0 and (w.get("ready") or 0) >= (w.get("desired") or 0)
                for w in active_wl
            )
        else:
            all_workloads_ready = bool(workloads) and all(
                (w.get("desired") or 0) > 0 and (w.get("ready") or 0) >= (w.get("desired") or 0)
                for w in workloads
            )
    elif active_slot == "rolling":
        unslotted = [w for w in workloads if w.get("slot") not in ("blue", "green")]
        slotted = [w for w in workloads if w.get("slot") in ("blue", "green")]
        if unslotted:
            standby_workloads = [
                w for w in slotted if (w.get("desired") or 0) == 0 and (w.get("ready") or 0) == 0
            ]
            leaked_slotted = [
                w for w in slotted if (w.get("desired") or 0) > 0 or (w.get("ready") or 0) > 0
            ]
            all_workloads_ready = (not leaked_slotted) and all(
                (w.get("desired") or 0) > 0 and (w.get("ready") or 0) >= (w.get("desired") or 0)
                for w in unslotted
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

    cnpg_clusters = cnpg_info.get("clusters") or []
    all_cnpg_healthy = (
        all(bool(c.get("healthy")) for c in cnpg_clusters)
        and not _cnpg_inspection_error_is_blocking(cnpg_info, _has_cnpg_pods(all_pods))
    )

    payload = {
        "env": profile["env"],
        "namespace": namespace,
        "context": profile["context"],
        "registry": profile.get("registry", DEFAULT_REGISTRY),
        "active_slot": active_slot,
        **({"resolve_ip": effective_resolve_ip} if effective_resolve_ip else {}),
        "pods": {"ready": ready_pods, "total": total_pods},
        "workloads": workloads,
        **({"standby_workloads": standby_workloads} if standby_workloads else {}),
        "ingresses": ingresses,
        "database": cnpg_info,
        "cluster_ha": cluster_ha,
        "etl_namespace": {"namespace": etl_ns, "cronjobs": etl_jobs},
        "status_namespace": {"namespace": status_ns, "workloads": status_workloads},
        "observability": {
            "victoriametrics": vm_health,
            "glitchtip": glitchtip_health,
            "statuspage": statuspage_health,
        },
        "healthy": all_workloads_ready and all_cnpg_healthy,
    }
    return redact_mapping(payload, known_secrets)


def _fetch_registry_digest(
    registry: str,
    repo_path: str,
    tag: str,
    *,
    ca_file: str = "",
) -> tuple[str | None, str | None]:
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
    res = _http_probe(url, method="HEAD", headers={"Accept": accept}, timeout=5.0, ca_file=ca_file)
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
    resolve_ip: str | None = None,
) -> dict[str, Any]:
    """End-to-end health probe (/api/health, /api/status, web, StatusPage), CNPG health, & private registry digest parity."""
    env_vars: dict[str, str] = dict(profile.get("env_vars") or {})
    known_secrets = extract_known_secrets(env_vars)
    namespace = str(profile["namespace"])
    registry = str(profile.get("registry") or DEFAULT_REGISTRY).rstrip("/")
    api_base = (profile.get("api_base_url") or profile.get("app_base_url") or "").rstrip("/")
    web_base = (profile.get("app_base_url") or "").rstrip("/")
    statuspage_base = (profile.get("statuspage_url") or "").rstrip("/")
    effective_resolve_ip = resolve_ingress_ip(profile, resolve_ip)
    valid_ca_file = validate_ca_file(ca_file)

    checks: list[dict[str, Any]] = []

    # 1. API health (/api/health with /healthz fallback) + /api/status
    if api_base:
        api_health = _http_probe(
            f"{api_base}/api/health",
            resolve_ip=effective_resolve_ip,
            ca_file=valid_ca_file,
        )
        health_endpoint = "/api/health"
        if not api_health["ok"] and api_health["http_status"] == 404:
            api_health = _http_probe(
                f"{api_base}/healthz",
                resolve_ip=effective_resolve_ip,
                ca_file=valid_ca_file,
            )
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

        api_status = _http_probe(
            f"{api_base}/api/status",
            resolve_ip=effective_resolve_ip,
            ca_file=valid_ca_file,
        )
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
        web_res = _http_probe(
            f"{web_base}/",
            resolve_ip=effective_resolve_ip,
            ca_file=valid_ca_file,
        )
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
        sp_probe = _probe_statuspage(
            statuspage_base,
            resolve_ip=effective_resolve_ip,
            ca_file=valid_ca_file,
            profile=profile,
            known_secrets=known_secrets,
        )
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

    # 4. Fetch namespace pods first (excluding Terminating pods) so CNPG CRD inspection knows whether CNPG pods are active
    pods_raw = run_kubectl_json(
        profile, ["get", "pods"], namespace=namespace, allow_not_found=True, known_secrets=known_secrets
    ) or {}
    all_pods = [
        p
        for p in (pods_raw.get("items") or [])
        if isinstance(p, dict) and not (p.get("metadata") or {}).get("deletionTimestamp")
    ]
    db_pods = [p for p in all_pods if is_database_pod(p)]
    app_pods = [p for p in all_pods if not is_database_pod(p)]
    has_cnpg_pods = _has_cnpg_pods(all_pods)

    # 5. Optional CNPG Cluster CRD health (gracefully skipped only when CRD absent or non-CNPG namespace RBAC) & Cluster HA visibility
    cnpg_info = _inspect_cnpg_clusters(profile, namespace, known_secrets)
    cluster_ha = _inspect_cluster_ha(profile, known_secrets)
    if _cnpg_inspection_error_is_blocking(cnpg_info, has_cnpg_pods):
        checks.append(
            {
                "name": "cnpg_cluster_inspection",
                "ok": False,
                "error": cnpg_info["error"],
            }
        )
    for cluster in cnpg_info.get("clusters") or []:
        c_ok = bool(cluster.get("healthy"))
        c_entry: dict[str, Any] = {
            "name": f"cnpg_cluster:{cluster.get('name')}",
            "ok": c_ok,
            "instances": cluster.get("instances"),
            "ready_instances": cluster.get("ready_instances"),
            "current_primary": cluster.get("current_primary"),
            "phase": cluster.get("phase"),
        }
        if not c_ok:
            c_entry["error"] = (
                f"CNPG cluster {cluster.get('name')} 未就绪: "
                f"ready={cluster.get('ready_instances')}/{cluster.get('instances')}, "
                f"primary={cluster.get('current_primary')}, phase={cluster.get('phase')}"
            )
        checks.append(c_entry)

    # 6. Slot consistency & private registry digest parity against active-slot application workload pods ONLY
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

    # In Blue/Green mode, verify ONLY active-slot app pods (standby slot keeps previous digest for instant rollback).
    # In Rolling mode, verify unslotted app pods and flag any undrained non-terminating slotted pods (which leak into unslotted Services).
    if active_slot in ("blue", "green"):
        slotted_pods = [
            p for p in app_pods if ((p.get("metadata") or {}).get("labels") or {}).get("app.kubernetes.io/slot") in ("blue", "green")
        ]
        if slotted_pods:
            pod_items = [
                p for p in slotted_pods
                if ((p.get("metadata") or {}).get("labels") or {}).get("app.kubernetes.io/slot") == active_slot
            ]
        else:
            pod_items = app_pods
    elif active_slot == "rolling":
        unslotted_pods = [
            p for p in app_pods if ((p.get("metadata") or {}).get("labels") or {}).get("app.kubernetes.io/slot") not in ("blue", "green")
        ]
        leaked_slotted_pods = [
            p for p in app_pods if ((p.get("metadata") or {}).get("labels") or {}).get("app.kubernetes.io/slot") in ("blue", "green")
        ]
        if leaked_slotted_pods:
            checks.append(
                {
                    "name": "rolling_slot_isolation",
                    "ok": False,
                    "error": f"rolling 模式下仍存在 {len(leaked_slotted_pods)} 个未清空的槽位 Pod, 会污染无槽位 Service 流量",
                }
            )
        pod_items = unslotted_pods or app_pods
    else:
        pod_items = app_pods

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
                image_ref = image
                if "/" not in image or image.startswith("sha256:"):
                    image_ref = image_id.removeprefix("docker-pullable://")
                pod_reg, repo_path, tag = _parse_image_ref(image_ref)
                registry_host = registry.replace("https://", "").replace("http://", "")
                from_private_registry = pod_reg == registry_host

                expected_digest = expected_map.get(comp)
                digest_source = "expected_manifest"
                reg_err: str | None = None
                if not expected_digest and from_private_registry:
                    expected_digest, reg_err = _fetch_registry_digest(
                        registry, repo_path, tag, ca_file=valid_ca_file
                    )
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
                    entry["error"] = f"镜像未使用私有仓库 {registry_host}: {image_ref or image}"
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
        **({"resolve_ip": effective_resolve_ip} if effective_resolve_ip else {}),
        "excluded_db_pod_count": len(db_pods),
        "database": cnpg_info,
        "cluster_ha": cluster_ha,
        "ok": all_ok,
        "checks": checks,
    }
    return redact_mapping(payload, known_secrets)
