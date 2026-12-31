"""Hermetic tests for scripts/cbictl and deploy/k8s HA manifests."""

from __future__ import annotations

import base64
import hashlib
import io
import json
import os
import re
import shutil
import socket
import ssl
import stat
import subprocess
import sys
import tarfile
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parents[3]
CBICTL = REPO_ROOT / "scripts" / "cbictl"
GITLAB_CI = REPO_ROOT / ".gitlab-ci.yml"
K8S_ROOT = REPO_ROOT / "deploy" / "k8s"
DOCKER_ROOT = REPO_ROOT / "deploy" / "docker"

SAMPLE_DIGEST_API = "sha256:" + "a" * 64
SAMPLE_DIGEST_WEB = "sha256:" + "b" * 64
SAMPLE_DIGEST_OTHER = "sha256:" + "f" * 64


def _load_yaml_docs(text: str) -> list[Any]:
    """Parse multi-document YAML hermetically using Bun.YAML (project runtime) or Ruby fallback."""
    if shutil.which("bun"):
        script = (
            "const fs = require('node:fs');"
            "const raw = fs.readFileSync(0, 'utf8');"
            "const parts = raw.split(/^---\\s*$/m).map(s => s.trim()).filter(Boolean);"
            "const docs = [];"
            "for (const part of parts) {"
            "  const parsed = Bun.YAML.parse(part);"
            "  if (parsed !== null && parsed !== undefined) docs.push(parsed);"
            "}"
            "process.stdout.write(JSON.stringify(docs));"
        )
        proc = subprocess.run(
            ["bun", "-e", script],
            input=text,
            capture_output=True,
            text=True,
            check=True,
            timeout=15,
        )
        return json.loads(proc.stdout)

    if shutil.which("ruby"):
        proc = subprocess.run(
            [
                "ruby",
                "-ryaml",
                "-rjson",
                "-e",
                "docs = []; YAML.load_stream($stdin.read) { |d| docs << d unless d.nil? }; puts JSON.generate(docs)",
            ],
            input=text,
            capture_output=True,
            text=True,
            check=True,
            timeout=15,
        )
        return json.loads(proc.stdout)

    raise unittest.SkipTest("Neither bun nor ruby is installed for YAML parsing")


def _write_executable(path: Path, content: str) -> Path:
    path.write_text(content, encoding="utf-8")
    path.chmod(path.stat().st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)
    return path


def _make_stub_kubectl(
    td: Path,
    *,
    active_slot: str | None = None,
    web_slot: str | None = None,
    fail_web_patch: bool = False,
    fail_rollout_status_target: str | None = None,
    max_unavailable: int = 0,
    pod_image_api: str | None = None,
    pod_image_id_api: str | None = None,
    pod_digest_api: str = SAMPLE_DIGEST_API,
    pod_image_web: str | None = None,
    pod_image_id_web: str | None = None,
    pod_digest_web: str = SAMPLE_DIGEST_WEB,
    traefik_nodeport: int | None = None,
    extra_pods: list[dict[str, Any]] | None = None,
    include_standby_pod: bool = False,
    include_postgres_pod: bool = False,
    include_cnpg_pods: bool = False,
    cnpg_only_replicas: bool = False,
    include_cnpg_pooler: bool = False,
    cnpg_clusters: list[dict[str, Any]] | None = None,
    cnpg_forbidden: bool = False,
    kube_system_ha: dict[str, list[int]] | None = None,
    kube_system_forbidden: bool = False,
) -> tuple[Path, Path]:
    """Create a hermetic stub kubectl that records all invocations, staged kustomizations, & stdin."""
    log_file = td / "kubectl-invocations.jsonl"
    state_file = td / "kubectl-state.json"
    state_file.write_text(
        json.dumps(
            {
                "api_slot": active_slot,
                "web_slot": active_slot if web_slot is None else web_slot,
                "fail_web_patch": fail_web_patch,
                "fail_rollout_status_target": fail_rollout_status_target,
                "max_unavailable": max_unavailable,
                "pod_image_api": pod_image_api or "registry.example.internal/app-base/api:preview-abc",
                "pod_image_id_api": pod_image_id_api,
                "pod_digest_api": pod_digest_api,
                "pod_image_web": pod_image_web or "registry.example.internal/app-base/web:preview-abc",
                "pod_image_id_web": pod_image_id_web,
                "pod_digest_web": pod_digest_web,
                "traefik_nodeport": traefik_nodeport,
                "extra_pods": extra_pods or [],
                "include_standby_pod": include_standby_pod,
                "include_postgres_pod": include_postgres_pod,
                "include_cnpg_pods": include_cnpg_pods,
                "cnpg_only_replicas": cnpg_only_replicas,
                "include_cnpg_pooler": include_cnpg_pooler,
                "cnpg_clusters": cnpg_clusters,
                "cnpg_forbidden": cnpg_forbidden,
                "kube_system_ha": kube_system_ha,
                "kube_system_forbidden": kube_system_forbidden,
            }
        ),
        encoding="utf-8",
    )

    script = f"""#!{sys.executable}
import json, sys
from pathlib import Path

log_file = Path({str(log_file)!r})
state_file = Path({str(state_file)!r})
state = json.loads(state_file.read_text(encoding="utf-8"))
argv = sys.argv[1:]
stdin_data = ""
staged_kustomization = ""
if ("-f" in argv and "-" in argv) or ("exec" in argv and "-i" in argv):
    stdin_data = sys.stdin.read()
if "-k" in argv:
    k_idx = argv.index("-k")
    if k_idx + 1 < len(argv):
        kp = Path(argv[k_idx + 1]) / "kustomization.yaml"
        if kp.is_file():
            staged_kustomization = kp.read_text(encoding="utf-8")

with log_file.open("a", encoding="utf-8") as fh:
    fh.write(json.dumps({{"argv": argv, "stdin": stdin_data, "staged_kustomization": staged_kustomization}}) + "\\n")

ns = "bi-preview"
clean = []
i = 0
while i < len(argv):
    tok = argv[i]
    if tok == "-n" and i + 1 < len(argv):
        ns = argv[i + 1]
        i += 2
        continue
    if tok.startswith("--kubeconfig=") or tok.startswith("--context=") or tok.startswith("--request-timeout="):
        i += 1
        continue
    if tok in ("--kubeconfig", "--context"):
        i += 2
        continue
    clean.append(tok)
    i += 1

cmd = clean[0] if clean else ""
sub = clean[1] if len(clean) > 1 else ""
target = clean[2] if len(clean) > 2 else ""

if cmd == "get":
    if sub == "service" and target == "traefik" and ns == "kube-system":
        node_port = state.get("traefik_nodeport")
        if node_port is None:
            print('Error from server (NotFound): services "traefik" not found', file=sys.stderr)
            sys.exit(1)
        print(json.dumps({{
            "metadata": {{"name": "traefik", "namespace": "kube-system"}},
            "spec": {{"ports": [{{"name": "web", "port": 80, "nodePort": node_port}}]}},
            "status": {{"loadBalancer": {{"ingress": [{{"ip": "127.0.0.1"}}]}}}},
        }}))
        sys.exit(0)
    if sub == "service" and target in ("app-base-api", "app-base-web"):
        sel = {{"app.kubernetes.io/name": target}}
        slot = state["api_slot"] if target == "app-base-api" else state["web_slot"]
        if slot:
            sel["app.kubernetes.io/slot"] = slot
        print(json.dumps({{"metadata": {{"name": target}}, "spec": {{"selector": sel}}}}))
        sys.exit(0)
    if sub == "deployment":
        if ns == "kube-system":
            if state.get("kube_system_forbidden"):
                print('Error from server (Forbidden): deployments.apps is forbidden in namespace "kube-system"', file=sys.stderr)
                sys.exit(1)
            ks_ha = state.get("kube_system_ha")
            if ks_ha is None or target not in ks_ha:
                print(f'Error from server (NotFound): deployments.apps "{{target}}" not found', file=sys.stderr)
                sys.exit(1)
            desired, ready = ks_ha[target]
            print(json.dumps({{
                "metadata": {{"name": target, "namespace": "kube-system"}},
                "spec": {{"replicas": desired}},
                "status": {{"readyReplicas": ready, "availableReplicas": ready}},
            }}))
            sys.exit(0)
        print(json.dumps({{
            "metadata": {{"name": target, "namespace": ns}},
            "spec": {{
                "replicas": 2,
                "strategy": {{
                    "type": "RollingUpdate",
                    "rollingUpdate": {{"maxUnavailable": state["max_unavailable"], "maxSurge": 1}}
                }}
            }},
            "status": {{"readyReplicas": 2, "availableReplicas": 2}}
        }}))
        sys.exit(0)
    if sub == "clusters.postgresql.cnpg.io":
        if state.get("cnpg_forbidden"):
            print('Error from server (Forbidden): clusters.postgresql.cnpg.io is forbidden', file=sys.stderr)
            sys.exit(1)
        cnpg_clusters = state.get("cnpg_clusters")
        if cnpg_clusters is None:
            print('error: the server doesn\\'t have a resource type "clusters.postgresql.cnpg.io"', file=sys.stderr)
            sys.exit(1)
        print(json.dumps({{"items": cnpg_clusters}}))
        sys.exit(0)
    if sub == "deployments":
        if ns == "status":
            items = [{{
                "metadata": {{"name": "app-base-status-page", "namespace": "status", "labels": {{}}}},
                "spec": {{
                    "replicas": 2,
                    "strategy": {{"type": "RollingUpdate", "rollingUpdate": {{"maxUnavailable": 0, "maxSurge": 1}}}},
                    "template": {{"spec": {{"containers": [{{"image": "registry.example.internal/app-base/status-page:latest"}}]}}}},
                }},
                "status": {{"readyReplicas": 2, "availableReplicas": 2}}
            }}]
        else:
            api_slot = state.get("api_slot")
            if api_slot in ("blue", "green"):
                other = "green" if api_slot == "blue" else "blue"
                items = [
                    {{
                        "metadata": {{"name": f"app-base-api-{{api_slot}}", "namespace": ns, "labels": {{"app.kubernetes.io/slot": api_slot}}}},
                        "spec": {{"replicas": 2, "strategy": {{"type": "RollingUpdate", "rollingUpdate": {{"maxUnavailable": 0, "maxSurge": 1}}}}, "template": {{"spec": {{"containers": [{{"image": state["pod_image_api"]}}]}}}}}},
                        "status": {{"readyReplicas": 2, "availableReplicas": 2}}
                    }},
                    {{
                        "metadata": {{"name": f"app-base-web-{{api_slot}}", "namespace": ns, "labels": {{"app.kubernetes.io/slot": api_slot}}}},
                        "spec": {{"replicas": 2, "strategy": {{"type": "RollingUpdate", "rollingUpdate": {{"maxUnavailable": 0, "maxSurge": 1}}}}, "template": {{"spec": {{"containers": [{{"image": state["pod_image_web"]}}]}}}}}},
                        "status": {{"readyReplicas": 2, "availableReplicas": 2}}
                    }},
                    {{
                        "metadata": {{"name": f"app-base-api-{{other}}", "namespace": ns, "labels": {{"app.kubernetes.io/slot": other}}}},
                        "spec": {{"replicas": 0, "strategy": {{"type": "RollingUpdate", "rollingUpdate": {{"maxUnavailable": 0, "maxSurge": 1}}}}, "template": {{"spec": {{"containers": [{{"image": state["pod_image_api"]}}]}}}}}},
                        "status": {{"readyReplicas": 0, "availableReplicas": 0}}
                    }},
                ]
            else:
                items = [
                    {{
                        "metadata": {{"name": "app-base-api", "namespace": ns, "labels": {{}}}},
                        "spec": {{"replicas": 2, "strategy": {{"type": "RollingUpdate", "rollingUpdate": {{"maxUnavailable": state["max_unavailable"], "maxSurge": 1}}}}, "template": {{"spec": {{"containers": [{{"image": state["pod_image_api"]}}]}}}}}},
                        "status": {{"readyReplicas": 2, "availableReplicas": 2}}
                    }},
                    {{
                        "metadata": {{"name": "app-base-web", "namespace": ns, "labels": {{}}}},
                        "spec": {{"replicas": 2, "strategy": {{"type": "RollingUpdate", "rollingUpdate": {{"maxUnavailable": state["max_unavailable"], "maxSurge": 1}}}}, "template": {{"spec": {{"containers": [{{"image": state["pod_image_web"]}}]}}}}}},
                        "status": {{"readyReplicas": 2, "availableReplicas": 2}}
                    }},
                ]
        print(json.dumps({{"items": items}}))
        sys.exit(0)
    if sub == "ingress":
        print(json.dumps({{"items": [{{
            "metadata": {{"name": "app-base-ingress", "namespace": ns}},
            "spec": {{
                "tls": [{{"hosts": ["preview.example.internal"]}}],
                "rules": [{{
                    "host": "preview.example.internal",
                    "http": {{"paths": [
                        {{"path": "/api", "backend": {{"service": {{"name": "app-base-api"}}}}}},
                        {{"path": "/", "backend": {{"service": {{"name": "app-base-web"}}}}}}
                    ]}}
                }}]
            }}
        }}]}}))
        sys.exit(0)
    if sub == "cronjobs":
        print(json.dumps({{"items": [
            {{"metadata": {{"name": "app-base-daily-batch"}}, "spec": {{"schedule": "0 19 * * *", "suspend": False}}, "status": {{"lastScheduleTime": "2026-12-17T11:00:00Z"}}}},
            {{"metadata": {{"name": "app-base-report-push"}}, "spec": {{"schedule": "15 19 * * *", "suspend": False}}, "status": {{"lastScheduleTime": "2026-12-17T11:15:00Z"}}}},
        ]}}))
        sys.exit(0)
    if sub == "pods":
        api_slot = state.get("api_slot")
        api_labels = {{"app.kubernetes.io/component": "api"}}
        web_labels = {{"app.kubernetes.io/component": "web"}}
        if api_slot in ("blue", "green"):
            api_labels["app.kubernetes.io/slot"] = api_slot
            web_labels["app.kubernetes.io/slot"] = api_slot
        api_image_id = state.get("pod_image_id_api") or ("docker-pullable://" + state["pod_image_api"] + "@" + state["pod_digest_api"])
        web_image_id = state.get("pod_image_id_web") or ("docker-pullable://" + state["pod_image_web"] + "@" + state["pod_digest_web"])
        pod_list = [
            {{
                "metadata": {{"name": "app-base-api-0", "labels": api_labels}},
                "status": {{"containerStatuses": [{{"name": "api", "ready": True, "image": state["pod_image_api"], "imageID": api_image_id}}]}}
            }},
            {{
                "metadata": {{"name": "app-base-web-0", "labels": web_labels}},
                "status": {{"containerStatuses": [{{"name": "web", "ready": True, "image": state["pod_image_web"], "imageID": web_image_id}}]}}
            }},
        ]
        if state.get("extra_pods"):
            pod_list.extend(state["extra_pods"])
        if state.get("include_standby_pod") and api_slot in ("blue", "green"):
            other = "green" if api_slot == "blue" else "blue"
            pod_list.append({{
                "metadata": {{"name": f"app-base-api-{{other}}-old", "labels": {{"app.kubernetes.io/component": "api", "app.kubernetes.io/slot": other}}}},
                "status": {{"containerStatuses": [{{"name": "api", "ready": True, "image": state["pod_image_api"], "imageID": "docker-pullable://" + state["pod_image_api"] + "@" + {SAMPLE_DIGEST_OTHER!r}}}]}}
            }})
        if state.get("include_postgres_pod"):
            pod_list.append({{
                "metadata": {{"name": "app-base-postgres-0", "labels": {{"app.kubernetes.io/component": "postgres"}}}},
                "status": {{"phase": "Running", "containerStatuses": [{{"name": "postgres", "ready": True, "image": "postgres:16-alpine", "imageID": "docker-pullable://postgres:16-alpine@" + {SAMPLE_DIGEST_API!r}}}]}}
            }})
        if state.get("include_cnpg_pods"):
            roles = [("app-base-pg-1", "replica"), ("app-base-pg-2", "replica" if state.get("cnpg_only_replicas") else "primary"), ("app-base-pg-3", "replica")]
            for cname, crole in roles:
                pod_list.append({{
                    "metadata": {{
                        "name": cname,
                        "labels": {{
                            "cnpg.io/cluster": "app-base-pg",
                            "cnpg.io/instanceName": cname,
                            "cnpg.io/instanceRole": crole,
                            "role": crole,
                        }},
                    }},
                    "status": {{
                        "phase": "Running",
                        "containerStatuses": [
                            {{
                                "name": "postgres",
                                "ready": True,
                                "image": "ghcr.io/cloudnative-pg/postgresql:16.16-minimal-bookworm",
                                "imageID": "docker-pullable://ghcr.io/cloudnative-pg/postgresql@sha256:" + "c" * 64,
                            }},
                        ],
                    }},
                }})
        if state.get("include_cnpg_pooler"):
            pod_list.append({{
                "metadata": {{
                    "name": "app-base-pg-pooler-rw-0",
                    "labels": {{"cnpg.io/poolerName": "app-base-pg-pooler-rw"}},
                }},
                "status": {{
                    "phase": "Running",
                    "containerStatuses": [
                        {{
                            "name": "pgbouncer",
                            "ready": True,
                            "image": "ghcr.io/cloudnative-pg/pgbouncer:1.23.1",
                            "imageID": "docker-pullable://ghcr.io/cloudnative-pg/pgbouncer@sha256:" + "d" * 64,
                        }},
                    ],
                }},
            }})
        print(json.dumps({{"items": pod_list}}))
        sys.exit(0)

if cmd == "rollout" and sub == "status":
    fail_target = state.get("fail_rollout_status_target")
    if fail_target and target == fail_target:
        print(f"simulated rollout failure on {{target}}", file=sys.stderr)
        sys.exit(1)
    print(f"deployment {{target}} successfully rolled out")
    sys.exit(0)

if cmd == "exec":
    if "cbictl-pg-dump" in clean:
        sys.stdout.buffer.write(b"PGDMP_IN_CLUSTER_SNAPSHOT_V1")
        sys.exit(0)
    if "cbictl-psql" in clean:
        sys.exit(0)
    if "cbictl-pg-restore" in clean:
        sys.exit(0)

if cmd == "patch" and sub == "service":
    if target == "app-base-web" and state.get("fail_web_patch"):
        print("simulated web patch failure", file=sys.stderr)
        sys.exit(1)
    for idx, tok in enumerate(clean):
        if tok == "-p" and idx + 1 < len(clean):
            patch_obj = json.loads(clean[idx + 1])
            slot = ((patch_obj.get("spec") or {{}}).get("selector") or {{}}).get("app.kubernetes.io/slot")
            if slot:
                if target == "app-base-api":
                    state["api_slot"] = slot
                elif target == "app-base-web":
                    state["web_slot"] = slot
                state_file.write_text(json.dumps(state), encoding="utf-8")
    print(f"service/{{target}} patched")
    sys.exit(0)

print(f"ok: {{' '.join(clean)}}")
sys.exit(0)
"""
    stub = _write_executable(td / "stub-kubectl", script)
    return stub, log_file


def _make_stub_builder(td: Path) -> tuple[Path, Path]:
    """Create a hermetic stub docker/nerdctl binary returning deterministic sha256 digests."""
    log_file = td / "builder-invocations.jsonl"
    script = f"""#!{sys.executable}
import json, sys
from pathlib import Path

log_file = Path({str(log_file)!r})
argv = sys.argv[1:]
with log_file.open("a", encoding="utf-8") as fh:
    fh.write(json.dumps({{"argv": argv}}) + "\\n")

if argv and argv[0] == "push":
    ref = argv[1]
    digest = {SAMPLE_DIGEST_API!r} if "/api:" in ref else {SAMPLE_DIGEST_WEB!r}
    print(f"latest: digest: {{digest}} size: 1234")
    sys.exit(0)
print("ok")
sys.exit(0)
"""
    stub = _write_executable(td / "stub-docker", script)
    return stub, log_file


def _make_stub_pg_tools(td: Path, *, checksum_drift: bool = False) -> tuple[dict[str, str], Path]:
    """Create hermetic stub psql, pg_dump, and pg_restore binaries tracking exact invocation order."""
    order_log = td / "pg-order.jsonl"
    applied_file = td / "pg-applied.json"
    applied_file.write_text(json.dumps({}), encoding="utf-8")

    psql_script = f"""#!{sys.executable}
import json, os, re, sys
from pathlib import Path

order_log = Path({str(order_log)!r})
applied_file = Path({str(applied_file)!r})
sql = sys.stdin.read()
with order_log.open("a", encoding="utf-8") as fh:
    fh.write(json.dumps({{
        "tool": "psql",
        "argv": sys.argv[1:],
        "pghost": os.environ.get("PGHOST"),
        "pgport": os.environ.get("PGPORT"),
        "pgdatabase": os.environ.get("PGDATABASE"),
        "pguser": os.environ.get("PGUSER"),
        "sql_head": sql[:120],
    }}) + "\\n")

applied = json.loads(applied_file.read_text(encoding="utf-8"))
if {checksum_drift!r} and not applied:
    applied["0001_extensions_and_schemas"] = "0" * 64

if "SELECT version, checksum FROM control.schema_migrations" in sql:
    for k in sorted(applied.keys()):
        print(f"{{k}}|{{applied[k]}}")
    sys.exit(0)

for m in re.finditer(r"INSERT INTO control\\.schema_migrations \\(version, checksum\\) VALUES \\('([^']+)', '([^']+)'\\)", sql):
    applied[m.group(1)] = m.group(2)
applied_file.write_text(json.dumps(applied), encoding="utf-8")
sys.exit(0)
"""

    pg_dump_script = f"""#!{sys.executable}
import json, sys
from pathlib import Path

order_log = Path({str(order_log)!r})
argv = sys.argv[1:]
with order_log.open("a", encoding="utf-8") as fh:
    fh.write(json.dumps({{"tool": "pg_dump", "argv": argv}}) + "\\n")

out_path = None
for tok in argv:
    if tok.startswith("--file="):
        out_path = Path(tok.split("=", 1)[1])
if out_path is None:
    print("missing --file", file=sys.stderr)
    sys.exit(1)
out_path.write_bytes(b"PGDMP_CUSTOM_HERMETIC_SNAPSHOT_V1")
sys.exit(0)
"""

    pg_restore_script = f"""#!{sys.executable}
import json, sys
from pathlib import Path

order_log = Path({str(order_log)!r})
argv = sys.argv[1:]
with order_log.open("a", encoding="utf-8") as fh:
    fh.write(json.dumps({{"tool": "pg_restore", "argv": argv}}) + "\\n")
sys.exit(0)
"""

    psql_bin = _write_executable(td / "stub-psql", psql_script)
    dump_bin = _write_executable(td / "stub-pg-dump", pg_dump_script)
    restore_bin = _write_executable(td / "stub-pg-restore", pg_restore_script)
    return {
        "CBICTL_PSQL_BIN": str(psql_bin),
        "CBICTL_PG_DUMP_BIN": str(dump_bin),
        "CBICTL_PG_RESTORE_BIN": str(restore_bin),
    }, order_log


def _make_sample_oci_archive(td: Path) -> tuple[Path, str]:
    """Create a valid minimal OCI layout .tar.gz archive and return (path, manifest_digest)."""
    cfg_bytes = json.dumps({"architecture": "amd64", "os": "linux"}).encode("utf-8")
    cfg_hex = hashlib.sha256(cfg_bytes).hexdigest()
    layer_bytes = b"hermetic-oci-layer-payload"
    layer_hex = hashlib.sha256(layer_bytes).hexdigest()
    manifest_bytes = json.dumps(
        {
            "schemaVersion": 2,
            "mediaType": "application/vnd.oci.image.manifest.v1+json",
            "config": {
                "mediaType": "application/vnd.oci.image.config.v1+json",
                "digest": f"sha256:{cfg_hex}",
                "size": len(cfg_bytes),
            },
            "layers": [
                {
                    "mediaType": "application/vnd.oci.image.layer.v1.tar+gzip",
                    "digest": f"sha256:{layer_hex}",
                    "size": len(layer_bytes),
                }
            ],
        }
    ).encode("utf-8")
    manifest_hex = hashlib.sha256(manifest_bytes).hexdigest()
    manifest_digest = f"sha256:{manifest_hex}"
    index_bytes = json.dumps(
        {
            "schemaVersion": 2,
            "manifests": [
                {
                    "mediaType": "application/vnd.oci.image.manifest.v1+json",
                    "digest": manifest_digest,
                    "size": len(manifest_bytes),
                }
            ],
        }
    ).encode("utf-8")

    archive_path = td / "api-sample.oci.tar.gz"
    with tarfile.open(archive_path, "w:gz") as tf:
        for rel, data in (
            ("index.json", index_bytes),
            (f"blobs/sha256/{manifest_hex}", manifest_bytes),
            (f"blobs/sha256/{cfg_hex}", cfg_bytes),
            (f"blobs/sha256/{layer_hex}", layer_bytes),
        ):
            info = tarfile.TarInfo(name=rel)
            info.size = len(data)
            tf.addfile(info, io.BytesIO(data))
    return archive_path, manifest_digest


class _MockRegistryV2Server:
    """Ephemeral loopback Docker Registry v2 / Harbor server with optional Bearer auth."""

    def __init__(self, *, require_bearer: bool = False) -> None:
        self.require_bearer = require_bearer
        self.blobs: dict[str, bytes] = {}
        self.manifests: dict[tuple[str, str], tuple[str, str, bytes]] = {}
        self._uploads: dict[str, str] = {}
        outer = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, fmt: str, *args: Any) -> None:
                return

            def _check_auth(self) -> bool:
                if not outer.require_bearer:
                    return True
                auth = self.headers.get("Authorization", "")
                if auth == "Bearer hermetic-token-123":
                    return True
                self.send_response(401)
                self.send_header(
                    "WWW-Authenticate",
                    f'Bearer realm="http://127.0.0.1:{outer.port}/service/token",service="harbor-registry",scope="repository:app-base/api:pull,push"',
                )
                self.end_headers()
                return False

            def do_HEAD(self) -> None:
                if not self._check_auth():
                    return
                m = re.match(r"^/v2/(.+)/manifests/([^/]+)$", self.path)
                if m:
                    key = (m.group(1), m.group(2))
                    if key in outer.manifests:
                        digest, media_type, body = outer.manifests[key]
                        self.send_response(200)
                        self.send_header("Docker-Content-Digest", digest)
                        self.send_header("Content-Type", media_type)
                        self.send_header("Content-Length", str(len(body)))
                        self.end_headers()
                        return
                    self.send_response(404)
                    self.end_headers()
                    return
                mb = re.match(r"^/v2/(.+)/blobs/(sha256:[0-9a-f]{64})$", self.path)
                if mb:
                    self.send_response(200 if mb.group(2) in outer.blobs else 404)
                    self.end_headers()
                    return
                self.send_response(404)
                self.end_headers()

            def do_GET(self) -> None:
                if self.path.startswith("/service/token"):
                    auth = self.headers.get("Authorization", "")
                    if not auth.startswith("Basic "):
                        self.send_response(401)
                        self.end_headers()
                        return
                    body = json.dumps({"token": "hermetic-token-123"}).encode("utf-8")
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                    return
                if not self._check_auth():
                    return
                m = re.match(r"^/v2/(.+)/manifests/([^/]+)$", self.path)
                if m:
                    key = (m.group(1), m.group(2))
                    if key in outer.manifests:
                        digest, media_type, body = outer.manifests[key]
                        self.send_response(200)
                        self.send_header("Docker-Content-Digest", digest)
                        self.send_header("Content-Type", media_type)
                        self.send_header("Content-Length", str(len(body)))
                        self.end_headers()
                        self.wfile.write(body)
                        return
                mb = re.match(r"^/v2/(.+)/blobs/(sha256:[0-9a-f]{64})$", self.path)
                if mb and mb.group(2) in outer.blobs:
                    body = outer.blobs[mb.group(2)]
                    self.send_response(200)
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                    return
                self.send_response(404)
                self.end_headers()

            def do_POST(self) -> None:
                if not self._check_auth():
                    return
                m = re.match(r"^/v2/(.+)/blobs/uploads/$", self.path)
                if m:
                    uid = str(len(outer._uploads) + 1)
                    outer._uploads[uid] = m.group(1)
                    self.send_response(202)
                    self.send_header("Location", f"/v2/{m.group(1)}/blobs/uploads/{uid}")
                    self.end_headers()
                    return
                self.send_response(404)
                self.end_headers()

            def do_PUT(self) -> None:
                if not self._check_auth():
                    return
                length = int(self.headers.get("Content-Length", "0"))
                body = self.rfile.read(length) if length > 0 else b""
                if "/blobs/uploads/" in self.path and "digest=" in self.path:
                    digest = self.path.split("digest=", 1)[1].split("&", 1)[0]
                    digest = digest.replace("%3A", ":").replace("%3a", ":")
                    outer.blobs[digest] = body
                    self.send_response(201)
                    self.send_header("Docker-Content-Digest", digest)
                    self.end_headers()
                    return
                m = re.match(r"^/v2/(.+)/manifests/([^/]+)$", self.path)
                if m:
                    digest = f"sha256:{hashlib.sha256(body).hexdigest()}"
                    ctype = self.headers.get("Content-Type", "application/vnd.oci.image.manifest.v1+json")
                    outer.manifests[(m.group(1), m.group(2))] = (digest, ctype, body)
                    self.send_response(201)
                    self.send_header("Docker-Content-Digest", digest)
                    self.end_headers()
                    return
                self.send_response(404)
                self.end_headers()

        self._server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.host, self.port = self._server.server_address
        self.address = f"127.0.0.1:{self.port}"
        self._thread = threading.Thread(target=self._server.serve_forever, daemon=True)

    def __enter__(self) -> "_MockRegistryV2Server":
        self._thread.start()
        return self

    def __exit__(self, *args: Any) -> None:
        self._server.shutdown()
        self._server.server_close()
        self._thread.join(timeout=5)


class _MockOpsHttpServer:
    """Ephemeral loopback HTTP server simulating API, Web, StatusPage, VM, GlitchTip, and Registry v2."""

    def __init__(self, *, api_health_404: bool = False, registry_digests: dict[str, str] | None = None) -> None:
        self.api_health_404 = api_health_404
        self.seen_hosts: list[str] = []
        self.registry_digests = registry_digests or {
            "app-base/api": SAMPLE_DIGEST_API,
            "app-base/web": SAMPLE_DIGEST_WEB,
        }
        outer = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, fmt: str, *args: Any) -> None:
                return

            def do_HEAD(self) -> None:
                m = re.match(r"^/v2/(.+)/manifests/([^/]+)$", self.path)
                if m and m.group(1) in outer.registry_digests:
                    self.send_response(200)
                    self.send_header("Docker-Content-Digest", outer.registry_digests[m.group(1)])
                    self.end_headers()
                    return
                self.send_response(404)
                self.end_headers()

            def do_GET(self) -> None:
                host_hdr = self.headers.get("Host")
                if host_hdr:
                    outer.seen_hosts.append(host_hdr)
                if self.path == "/api/health":
                    if outer.api_health_404:
                        self.send_response(404)
                        self.end_headers()
                        return
                    self._send_json(200, {"ok": True, "status": "ok"})
                elif self.path in ("/healthz", "/readyz"):
                    self._send_json(200, {"ok": True, "status": "ok", "releaseExists": True, "activeVersion": "v20261217"})
                elif self.path == "/api/status":
                    self._send_json(200, {"ok": True, "overallStatus": "healthy"})
                elif self.path == "/health":
                    self._send_json(200, {"status": "ok"})
                elif self.path == "/_health/":
                    self._send_json(200, {"status": "ok"})
                elif self.path == "/":
                    body = b"<!doctype html><html><body>app-base</body></html>"
                    self.send_response(200)
                    self.send_header("Content-Type", "text/html")
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                else:
                    self.send_response(404)
                    self.end_headers()

            def _send_json(self, code: int, payload: dict[str, Any]) -> None:
                body = json.dumps(payload).encode("utf-8")
                self.send_response(code)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

        self._server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.host, self.port = self._server.server_address
        self.base_url = f"http://{self.host}:{self.port}"
        self._thread = threading.Thread(target=self._server.serve_forever, daemon=True)

    def __enter__(self) -> "_MockOpsHttpServer":
        self._thread.start()
        return self

    def __exit__(self, *args: Any) -> None:
        self._server.shutdown()
        self._server.server_close()
        self._thread.join(timeout=5)


class TestCbictlAndOpsDeliverables(unittest.TestCase):
    def _run_cli(
        self,
        args: list[str],
        *,
        home: Path,
        extra_env: dict[str, str] | None = None,
    ) -> subprocess.CompletedProcess[str]:
        env = {
            "PATH": os.environ.get("PATH", ""),
            "HOME": str(home),
            "LANG": "C.UTF-8",
            "CBICTL_ACTOR": "test-operator",
        }
        if extra_env:
            env.update(extra_env)
        return subprocess.run(
            [str(CBICTL), "--home", str(home), *args],
            cwd=str(REPO_ROOT),
            env=env,
            capture_output=True,
            text=True,
            timeout=30,
            check=False,
        )

    def _write_env_file(
        self,
        td: Path,
        *,
        namespace: str = "bi-preview",
        replicas: int = 2,
        base_url: str = "http://127.0.0.1:18080",
        statuspage_url: str | None = None,
        registry: str = "registry.example.internal",
        extra_lines: list[str] | None = None,
    ) -> Path:
        kc = td / "kubeconfig.yaml"
        kc.write_text("apiVersion: v1\nkind: Config\n", encoding="utf-8")
        lines = [
            "# hermetic test env",
            f"CBI_KUBECONFIG={kc}",
            "CBI_CONTEXT=k3s-app-base # inline comment should be stripped",
            f"CBI_NAMESPACE={namespace}",
            f"CBI_REGISTRY={registry}",
            f"CBI_REPLICAS={replicas} # inline comment",
            f"CBI_APP_BASE_URL={base_url}",
            f"CBI_API_BASE_URL={base_url}",
            f"CBI_STATUSPAGE_URL={statuspage_url or base_url}",
            f"CBI_VICTORIAMETRICS_URL={base_url}",
            f"GLITCHTIP_DSN=http://supersecretpublickey123@{base_url.removeprefix('http://')}/42",
            "AUTH_SESSION_SECRET=very-sensitive-session-secret-999999",
            "FEISHU_APP_SECRET=feishu-top-secret-888888",
            "CERBOS_ADMIN_PASS=cerbos-admin-pass-555555",
            "REPORT_WEBHOOK_URL=https://hooks.internal/services/hook-secret-444444",
            "DATABASE_URL=postgres://bi_admin:pgpass777@db.internal:5432/bi",
            "CONTROL_PLANE_ADMIN_PG_URL=postgres://pg_migrator:adminpass999@db.internal:5432/bi",
            "OBJECT_STORAGE_SECRET_ACCESS_KEY=minio-secret-key-666666",
        ]
        if extra_lines:
            lines.extend(extra_lines)
        env_file = td / f"{namespace}.env.k8s"
        env_file.write_text("\n".join(lines) + "\n", encoding="utf-8")
        return env_file

    def test_01_help_env_required_and_home_repo_boundary(self) -> None:
        self.assertTrue(os.access(CBICTL, os.X_OK), "scripts/cbictl must be executable")
        with tempfile.TemporaryDirectory() as raw_td:
            home = Path(raw_td) / "cbictl-home"
            res = self._run_cli(["help"], home=home)
            self.assertEqual(res.returncode, 0, res.stderr)
            for cmd in ("env", "build", "deploy", "upgrade", "rollback", "release", "publish", "db", "status", "verify"):
                self.assertIn(cmd, res.stdout)

            # Nested help
            res_deploy = self._run_cli(["help", "deploy"], home=home)
            self.assertEqual(res_deploy.returncode, 0)
            self.assertIn("--to-slot", res_deploy.stdout)
            self.assertIn("--reason", res_deploy.stdout)
            self.assertIn("--scope", res_deploy.stdout)

            # Missing --env must fail closed on ALL env-scoped commands including build (never default to prod!)
            for cmd in ("build", "deploy", "upgrade", "rollback", "status", "verify"):
                bad = self._run_cli([cmd, "--json"], home=home)
                self.assertEqual(bad.returncode, 2, f"{cmd} without --env should fail closed: {bad.stdout} {bad.stderr}")

            # Invalid --env value must fail closed
            bad_env = self._run_cli(["--env", "staging", "status", "--json"], home=home)
            self.assertEqual(bad_env.returncode, 2)

            # --home inside git repo MUST be rejected fail-closed!
            in_repo_home = REPO_ROOT / ".tmp-illegal-home"
            bad_home = self._run_cli(["env", "list", "--json"], home=in_repo_home)
            self.assertEqual(bad_home.returncode, 2)
            self.assertFalse(in_repo_home.exists())

            # Symlink --home MUST be rejected fail-closed!
            real_dir = Path(raw_td) / "real-home"
            real_dir.mkdir()
            sym_home = Path(raw_td) / "sym-home"
            sym_home.symlink_to(real_dir)
            bad_sym = self._run_cli(["env", "list", "--json"], home=sym_home)
            self.assertEqual(bad_sym.returncode, 2)

    def test_02_env_create_zero_code_execution_redaction_and_guards(self) -> None:
        with tempfile.TemporaryDirectory() as raw_td:
            td = Path(raw_td)
            home = td / "cbictl-home"
            pwn_a = td / "pwned_subshell"
            pwn_b = td / "pwned_backtick"
            pwn_c = td / "pwned_secret"

            env_file = self._write_env_file(
                td,
                extra_lines=[
                    f"BENIGN_MARKER=$(touch {pwn_a})",
                    f"BACKTICK_MARKER=`touch {pwn_b}`",
                    f"CUSTOM_API_TOKEN=$(touch {pwn_c})",
                ],
            )

            # Symlink --file rejected fail-closed
            sym_env = td / "sym.env.k8s"
            sym_env.symlink_to(env_file)
            self.assertEqual(
                self._run_cli(["env", "create", "--env", "preview", "--file", str(sym_env)], home=home).returncode,
                2,
            )

            # --yes without --reason rejected even without --prepare-namespace
            self.assertEqual(
                self._run_cli(["env", "create", "--env", "preview", "--file", str(env_file), "--yes"], home=home).returncode,
                2,
            )

            # Create env profile
            create_res = self._run_cli(
                ["env", "create", "--env", "preview", "--file", str(env_file), "--json"],
                home=home,
            )
            self.assertEqual(create_res.returncode, 0, create_res.stderr)
            self.assertFalse(pwn_a.exists(), "Command substitution $(...) was executed!")
            self.assertFalse(pwn_b.exists(), "Backtick command substitution was executed!")
            self.assertFalse(pwn_c.exists(), "Secret command substitution was executed!")

            # Zero secret leakage in stdout (including CERBOS_ADMIN_PASS & REPORT_WEBHOOK_URL)
            for secret in (
                "supersecretpublickey123",
                "very-sensitive-session-secret-999999",
                "feishu-top-secret-888888",
                "cerbos-admin-pass-555555",
                "hook-secret-444444",
                "pgpass777",
                "minio-secret-key-666666",
            ):
                self.assertNotIn(secret, create_res.stdout)

            # env show strictly redacts secrets and preserves parsed inline-comment stripped metadata
            show_res = self._run_cli(["env", "show", "--env", "preview", "--json"], home=home)
            self.assertEqual(show_res.returncode, 0, show_res.stderr)
            shown = json.loads(show_res.stdout)
            self.assertEqual(shown["context"], "k3s-app-base")
            self.assertEqual(shown["replicas"], 2)
            for k in (
                "AUTH_SESSION_SECRET",
                "FEISHU_APP_SECRET",
                "CERBOS_ADMIN_PASS",
                "REPORT_WEBHOOK_URL",
                "GLITCHTIP_DSN",
                "DATABASE_URL",
                "OBJECT_STORAGE_SECRET_ACCESS_KEY",
                "CUSTOM_API_TOKEN",
            ):
                self.assertEqual(shown["env_vars"][k], "[REDACTED]", f"{k} must be redacted")
            self.assertEqual(shown["env_vars"]["BENIGN_MARKER"], f"$(touch {pwn_a})")

            # Direct unit check of redact_text on underscored keys, quoted values, JSON, and base64
            sys.path.insert(0, str(REPO_ROOT / "scripts" / "cbictl-lib"))
            from redact import redact_text

            b64_secret = base64.b64encode(b"my-top-secret-val").decode("ascii")
            sample = f'FEISHU_APP_SECRET=abc123 secret="quoted-val" {{"token": "json-tok"}} raw={b64_secret}'
            scrubbed = redact_text(sample, ["my-top-secret-val"])
            for leaked in ("abc123", "quoted-val", "json-tok", b64_secret):
                self.assertNotIn(leaked, scrubbed)

            # Reject system namespace, non-default unallowlisted namespace, cross-env namespace, leading '-' context
            for bad_ns in ("kube-system", "default", "bi-prod", "bi-custom-unlisted"):
                bf = self._write_env_file(td, namespace=bad_ns, replicas=2)
                self.assertEqual(
                    self._run_cli(["env", "create", "--env", "preview", "--file", str(bf)], home=home).returncode,
                    2,
                    f"preview should reject namespace {bad_ns}",
                )

            # Reject export statements and prod replicas < 2
            bad_export = td / "export.env.k8s"
            bad_export.write_text("export CBI_NAMESPACE=bi-preview\n", encoding="utf-8")
            self.assertEqual(self._run_cli(["env", "create", "--env", "preview", "--file", str(bad_export)], home=home).returncode, 2)

            low_ha = self._write_env_file(td, namespace="bi-prod", replicas=1)
            self.assertEqual(self._run_cli(["env", "create", "--env", "prod", "--file", str(low_ha)], home=home).returncode, 2)

            # Overwriting existing prod profile via env configure requires --yes --reason (defaults to dry-run)
            prod_file = self._write_env_file(td, namespace="bi-prod", replicas=3)
            self.assertEqual(self._run_cli(["env", "create", "--env", "prod", "--file", str(prod_file)], home=home).returncode, 0)
            cfg_prod_default = self._run_cli(["env", "configure", "--env", "prod", "--set", "CBI_REPLICAS=4", "--json"], home=home)
            self.assertEqual(cfg_prod_default.returncode, 0)
            self.assertTrue(json.loads(cfg_prod_default.stdout)["dry_run"])
            self.assertEqual(json.loads(self._run_cli(["env", "show", "--env", "prod", "--json"], home=home).stdout)["replicas"], 3)
            self.assertEqual(
                self._run_cli(["env", "configure", "--env", "prod", "--set", "CBI_REPLICAS=4", "--yes"], home=home).returncode,
                2,
            )
            cfg_prod_live = self._run_cli(
                ["env", "configure", "--env", "prod", "--set", "CBI_REPLICAS=4", "--yes", "--reason", "scale prod", "--json"],
                home=home,
            )
            self.assertEqual(cfg_prod_live.returncode, 0, cfg_prod_live.stderr)
            self.assertEqual(json.loads(cfg_prod_live.stdout)["profile"]["replicas"], 4)

    def test_03_env_prepare_namespace_guard_and_stdin_secrets(self) -> None:
        with tempfile.TemporaryDirectory() as raw_td:
            td = Path(raw_td)
            home = td / "cbictl-home"
            stub_kubectl, klog = _make_stub_kubectl(td)
            env_file = self._write_env_file(td)

            dry_res = self._run_cli(
                ["env", "create", "--env", "preview", "--file", str(env_file), "--prepare-namespace", "--json"],
                home=home,
                extra_env={"CBICTL_KUBECTL_BIN": str(stub_kubectl)},
            )
            self.assertEqual(dry_res.returncode, 0, dry_res.stderr)
            self.assertTrue(json.loads(dry_res.stdout)["namespace_preparation"]["dry_run"])
            self.assertFalse(klog.exists())

            no_reason = self._run_cli(
                ["env", "create", "--env", "preview", "--file", str(env_file), "--prepare-namespace", "--yes", "--json"],
                home=home,
                extra_env={"CBICTL_KUBECTL_BIN": str(stub_kubectl)},
            )
            self.assertEqual(no_reason.returncode, 2)

            live_res = self._run_cli(
                [
                    "env", "create", "--env", "preview", "--file", str(env_file),
                    "--prepare-namespace", "--yes", "--reason", "bootstrap preview", "--json",
                ],
                home=home,
                extra_env={"CBICTL_KUBECTL_BIN": str(stub_kubectl)},
            )
            self.assertEqual(live_res.returncode, 0, live_res.stderr)
            self.assertNotIn("very-sensitive-session-secret-999999", live_res.stdout)
            calls = [json.loads(line) for line in klog.read_text(encoding="utf-8").splitlines()]
            self.assertEqual(len(calls), 3)
            # Verify --kubeconfig= and --context= hardening
            self.assertTrue(any(tok.startswith("--kubeconfig=") for tok in calls[0]["argv"]))
            self.assertTrue(any(tok.startswith("--context=") for tok in calls[0]["argv"]))
            for call in calls:
                self.assertNotIn("very-sensitive-session-secret-999999", " ".join(call["argv"]))
                self.assertNotIn("adminpass999", " ".join(call["argv"]))
            secret_doc = json.loads(calls[1]["stdin"])
            self.assertEqual(secret_doc["kind"], "Secret")
            self.assertEqual(secret_doc["metadata"]["name"], "app-base-secrets")
            self.assertIn("CERBOS_ADMIN_PASS", secret_doc["stringData"])
            self.assertIn("REPORT_WEBHOOK_URL", secret_doc["stringData"])
            # Privilege isolation: DB admin/migrator URLs must NEVER enter runtime app-base-secrets!
            self.assertNotIn("CONTROL_PLANE_ADMIN_PG_URL", secret_doc["stringData"])
            self.assertNotIn("MIGRATION_DATABASE_URL", secret_doc["stringData"])
            admin_secret_doc = json.loads(calls[2]["stdin"])
            self.assertEqual(admin_secret_doc["kind"], "Secret")
            self.assertEqual(admin_secret_doc["metadata"]["name"], "app-base-db-admin")
            self.assertIn("CONTROL_PLANE_ADMIN_PG_URL", admin_secret_doc["stringData"])

    def test_04_build_private_registry_allowlist_and_manifest_out(self) -> None:
        with tempfile.TemporaryDirectory() as raw_td:
            td = Path(raw_td)
            home = td / "cbictl-home"
            stub_docker, dlog = _make_stub_builder(td)

            # Default --dry-run requires --env and targets registry.example.internal
            dry_res = self._run_cli(
                ["build", "--env", "preview", "--component", "all", "--builder", "docker", "--json"],
                home=home,
                extra_env={"CBICTL_DOCKER_BIN": str(stub_docker)},
            )
            self.assertEqual(dry_res.returncode, 0, dry_res.stderr)
            dry_obj = json.loads(dry_res.stdout)
            self.assertTrue(dry_obj["dry_run"])
            self.assertEqual(dry_obj["registry"], "registry.example.internal")
            self.assertFalse(dry_obj["github_artifact_upload"])
            self.assertEqual([c["component"] for c in dry_obj["components"]], ["api", "web", "pipeline", "status-page"])
            self.assertFalse(dlog.exists())

            # Reject public/external registries (ghcr.io, docker.io, quay.io, public IP)
            for bad_reg in ("ghcr.io/evil", "docker.io/library", "quay.io/org", "8.8.8.8:5000"):
                res = self._run_cli(
                    ["build", "--env", "preview", "--component", "api", "--registry", bad_reg, "--dry-run", "--json"],
                    home=home,
                )
                self.assertEqual(res.returncode, 2, f"Expected exit 2 for external registry {bad_reg}")

            # Live build captures digests and writes --manifest-out
            manifest_out = td / "build-manifest.json"
            live_res = self._run_cli(
                [
                    "build", "--env", "preview", "--component", "api",
                    "--builder", "docker", "--manifest-out", str(manifest_out),
                    "--yes", "--reason", "test build", "--json",
                ],
                home=home,
                extra_env={"CBICTL_DOCKER_BIN": str(stub_docker)},
            )
            self.assertEqual(live_res.returncode, 0, live_res.stderr)
            live_obj = json.loads(live_res.stdout)
            self.assertEqual(live_obj["components"][0]["digest"], SAMPLE_DIGEST_API)
            self.assertTrue(manifest_out.is_file())
            self.assertTrue((home / "builds" / "latest-preview.json").is_file())

    def test_05_single_revision_apply_blue_green_split_brain_and_receipt(self) -> None:
        with _MockOpsHttpServer() as srv, tempfile.TemporaryDirectory() as raw_td:
            td = Path(raw_td)
            home = td / "cbictl-home"
            stub_kubectl, klog = _make_stub_kubectl(td, active_slot="blue")
            pg_env, pg_log = _make_stub_pg_tools(td)
            env_file = self._write_env_file(
                td,
                base_url=srv.base_url,
                extra_lines=["CBI_STRATEGY=blue-green", "CBI_DEFAULT_SLOT=blue"],
            )
            self.assertEqual(
                self._run_cli(["env", "create", "--env", "preview", "--file", str(env_file)], home=home).returncode,
                0,
            )

            # Defaults to --dry-run; honors CBI_STRATEGY=blue-green without explicit --to-slot
            dry_dep = self._run_cli(
                ["--env", "preview", "deploy", "--json"],
                home=home,
                extra_env={"CBICTL_KUBECTL_BIN": str(stub_kubectl), **pg_env},
            )
            self.assertEqual(dry_dep.returncode, 0, dry_dep.stderr)
            self.assertEqual(json.loads(dry_dep.stdout)["slot"], "blue")
            self.assertFalse(klog.exists())

            # Fail-closed guards: --yes without --reason, --reason without --yes, --yes+--dry-run, invalid --image-tag
            for bad_args in (
                ["--env", "preview", "deploy", "--yes"],
                ["--env", "preview", "deploy", "--yes", "--reason", "   "],
                ["--env", "preview", "deploy", "--reason", "audit only"],
                ["--env", "preview", "deploy", "--yes", "--dry-run", "--reason", "both"],
                ["--env", "preview", "deploy", "--image-tag", "bad/tag;rm"],
            ):
                res = self._run_cli(bad_args, home=home, extra_env={"CBICTL_KUBECTL_BIN": str(stub_kubectl), **pg_env})
                self.assertEqual(res.returncode, 2, f"Expected exit 2 for {bad_args}")

            # Symlink --receipt-out must be rejected BEFORE resolve()!
            target_file = td / "real-target.txt"
            target_file.write_text("DO_NOT_OVERWRITE", encoding="utf-8")
            sym_receipt = td / "sym-receipt.json"
            sym_receipt.symlink_to(target_file)
            sym_res = self._run_cli(
                [
                    "--env", "preview", "upgrade", "--to-slot", "green",
                    "--yes", "--reason", "symlink test", "--receipt-out", str(sym_receipt), "--json",
                ],
                home=home,
                extra_env={"CBICTL_KUBECTL_BIN": str(stub_kubectl), **pg_env},
            )
            self.assertNotEqual(sym_res.returncode, 0)
            self.assertEqual(target_file.read_text(encoding="utf-8"), "DO_NOT_OVERWRITE")

            # Live Blue/Green upgrade (runs pre-migration pg_dump -> db migrate -> single atomic apply -k, NO kubectl set image!)
            out_dir = td / "shared-out"
            out_dir.mkdir(mode=0o755)
            extra_receipt = out_dir / "ci-receipt.json"
            klog.unlink(missing_ok=True)
            up_res = self._run_cli(
                [
                    "--env", "preview", "upgrade",
                    "--image-tag", "sha-deadbeef",
                    "--yes", "--reason", "CBI-125 blue-green test",
                    "--receipt-out", str(extra_receipt),
                    "--json",
                ],
                home=home,
                extra_env={"CBICTL_KUBECTL_BIN": str(stub_kubectl), **pg_env},
            )
            self.assertEqual(up_res.returncode, 0, up_res.stderr)
            # Parent dir permissions of --receipt-out must NOT be clobbered to 0700!
            self.assertEqual(stat.S_IMODE(out_dir.stat().st_mode), 0o755)
            receipt = json.loads(up_res.stdout)
            self.assertEqual(receipt["slot"], "green")
            self.assertEqual(receipt["previous_slot"], "blue")
            self.assertEqual(receipt["outcome"], "succeeded")
            # Addendum #2: deployment-receipt-v1.json MUST contain db_schema_version & pre_migration_backup_id!
            self.assertTrue(receipt["db_schema_version"].startswith("0013_"))
            self.assertTrue(receipt["pre_migration_backup_id"].startswith("pg-preview-"))
            self.assertNotIn("adminpass999", Path(receipt["receipt_path"]).read_text(encoding="utf-8"))

            entries = [json.loads(line) for line in klog.read_text(encoding="utf-8").splitlines()]
            # Verify NO `kubectl set image` was run (single atomic revision!)
            self.assertFalse(any("set" in e["argv"] and "image" in e["argv"] for e in entries))
            apply_entries = [e for e in entries if "apply" in e["argv"] and "-k" in e["argv"]]
            self.assertEqual(len(apply_entries), 1)
            self.assertIn("omit-other-slot.yaml", apply_entries[0]["staged_kustomization"])
            self.assertIn('newTag: "sha-deadbeef"', apply_entries[0]["staged_kustomization"])

            # Verify rollout status gate ran BEFORE Service selector patch
            rollout_idxs = [i for i, e in enumerate(entries) if "rollout" in e["argv"] and "status" in e["argv"]]
            patch_idxs = [i for i, e in enumerate(entries) if "patch" in e["argv"] and "service" in e["argv"]]
            self.assertLess(max(rollout_idxs), min(patch_idxs))

            # Split-brain rollback protection: if web service patch fails, api service selector is reverted to previous_slot!
            td_sb = td / "split_brain"
            td_sb.mkdir()
            sb_kubectl, _ = _make_stub_kubectl(td_sb, active_slot="blue", fail_web_patch=True)
            sb_res = self._run_cli(
                ["--env", "preview", "upgrade", "--to-slot", "green", "--yes", "--reason", "test split revert", "--json"],
                home=home,
                extra_env={"CBICTL_KUBECTL_BIN": str(sb_kubectl), **pg_env},
            )
            self.assertEqual(sb_res.returncode, 1)
            sb_state = json.loads((td_sb / "kubectl-state.json").read_text(encoding="utf-8"))
            self.assertEqual(sb_state["api_slot"], "blue", "api Service selector must revert to blue on web patch failure")

            # Live Rolling -> Blue/Green transition MUST NOT apply bootstrap-service-slot.yaml during apply -k!
            td_r2bg = td / "rolling_to_bg"
            td_r2bg.mkdir()
            r2bg_kubectl, r2bg_log = _make_stub_kubectl(td_r2bg, active_slot=None)
            r2bg_res = self._run_cli(
                ["--env", "preview", "upgrade", "--to-slot", "green", "--yes", "--reason", "rolling to bg", "--json"],
                home=home,
                extra_env={"CBICTL_KUBECTL_BIN": str(r2bg_kubectl), **pg_env},
            )
            self.assertEqual(r2bg_res.returncode, 0, r2bg_res.stderr)
            r2bg_entries = [json.loads(l) for l in r2bg_log.read_text(encoding="utf-8").splitlines()]
            r2bg_apply = next(e for e in r2bg_entries if "apply" in e["argv"] and "-k" in e["argv"])
            self.assertNotIn("bootstrap-service-slot.yaml", r2bg_apply["staged_kustomization"])

            # --scope status and --scope etl dry-run previews work cleanly
            for scope_name in ("status", "etl"):
                sc_res = self._run_cli(
                    ["--env", "preview", "deploy", "--scope", scope_name, "--dry-run", "--json"],
                    home=home,
                    extra_env={"CBICTL_KUBECTL_BIN": str(stub_kubectl), **pg_env},
                )
                self.assertEqual(sc_res.returncode, 0, sc_res.stderr)
                self.assertEqual(json.loads(sc_res.stdout)["details"]["scope"], scope_name)

    def test_06_status_and_verify_blue_green_standby_isolation_and_digest_parity(self) -> None:
        with _MockOpsHttpServer() as srv, tempfile.TemporaryDirectory() as raw_td:
            td = Path(raw_td)
            home = td / "cbictl-home"
            reg_host = f"127.0.0.1:{srv.port}"
            # Include a standby-slot pod carrying an older digest (SAMPLE_DIGEST_OTHER); verify MUST ignore standby slot!
            stub_kubectl, _ = _make_stub_kubectl(
                td,
                active_slot="blue",
                pod_image_api=f"{reg_host}/app-base/api:preview-abc",
                pod_digest_api=SAMPLE_DIGEST_API,
                pod_image_web=f"{reg_host}/app-base/web:preview-abc",
                pod_digest_web=SAMPLE_DIGEST_WEB,
                include_standby_pod=True,
            )
            env_file = self._write_env_file(td, base_url=srv.base_url, registry=reg_host)
            self.assertEqual(
                self._run_cli(["env", "create", "--env", "preview", "--file", str(env_file)], home=home).returncode,
                0,
            )

            # status: healthy=True even when standby slot has replicas=0!
            st_json = self._run_cli(
                ["--env", "preview", "status", "--json"],
                home=home,
                extra_env={"CBICTL_KUBECTL_BIN": str(stub_kubectl)},
            )
            self.assertEqual(st_json.returncode, 0, st_json.stderr)
            st_obj = json.loads(st_json.stdout)
            self.assertTrue(st_obj["healthy"])
            self.assertEqual(st_obj["active_slot"], "blue")
            self.assertTrue(st_obj["observability"]["victoriametrics"]["reachable"])
            self.assertTrue(st_obj["observability"]["glitchtip"]["reachable"])
            self.assertTrue(st_obj["observability"]["statuspage"]["reachable"])
            self.assertNotIn("supersecretpublickey123", st_json.stdout)

            # verify with --build-manifest: PASS even though standby green pod has old digest!
            bm = td / "build.json"
            bm.write_text(
                json.dumps(
                    {
                        "components": [
                            {"component": "api", "digest": SAMPLE_DIGEST_API},
                            {"component": "web", "digest": SAMPLE_DIGEST_WEB},
                        ]
                    }
                ),
                encoding="utf-8",
            )
            ver_ok = self._run_cli(
                ["--env", "preview", "verify", "--build-manifest", str(bm), "--json"],
                home=home,
                extra_env={"CBICTL_KUBECTL_BIN": str(stub_kubectl)},
            )
            self.assertEqual(ver_ok.returncode, 0, ver_ok.stdout + ver_ok.stderr)
            ver_obj = json.loads(ver_ok.stdout)
            self.assertTrue(ver_obj["ok"])
            self.assertEqual(ver_obj["active_slot"], "blue")

            # verify FAIL when expected digest mismatches active slot
            ver_mismatch = self._run_cli(
                ["--env", "preview", "verify", "--expected-digest", f"api={SAMPLE_DIGEST_OTHER}", "--json"],
                home=home,
                extra_env={"CBICTL_KUBECTL_BIN": str(stub_kubectl)},
            )
            self.assertEqual(ver_mismatch.returncode, 1)

            # status & verify detect split-brain (api=blue, web=green)
            td_split = td / "split_detect"
            td_split.mkdir()
            split_kubectl, _ = _make_stub_kubectl(td_split, active_slot="blue", web_slot="green")
            st_split = self._run_cli(
                ["--env", "preview", "status", "--json"],
                home=home,
                extra_env={"CBICTL_KUBECTL_BIN": str(split_kubectl)},
            )
            self.assertFalse(json.loads(st_split.stdout)["healthy"])
            self.assertEqual(json.loads(st_split.stdout)["active_slot"], "split:blue/green")

    def test_07_k8s_ha_docker_and_kustomize_invariants(self) -> None:
        # 1) Validate Dockerfiles & api-entrypoint.mjs syntax
        api_df = (DOCKER_ROOT / "Dockerfile.api").read_text(encoding="utf-8")
        self.assertIn("node:22-bookworm-slim", api_df)
        self.assertIn("pnpm install --frozen-lockfile", api_df)
        self.assertIn("apps/web/package.json", api_df)
        self.assertIn("api-entrypoint.mjs", api_df)
        # Non-root writable lake dir (fixes EACCES mkdir '/app/.local-lake' in API pods)
        self.assertIn("LAKE_ROOT=/app/.local-lake", api_df)
        self.assertIn("chown 10001:10001 /app", api_df)
        pipeline_df = (DOCKER_ROOT / "Dockerfile.pipeline").read_text(encoding="utf-8")
        self.assertIn("psycopg[binary]", pipeline_df)
        self.assertIn("oven/bun", pipeline_df)
        self.assertIn("packages/platform-core", pipeline_df)
        self.assertIn("packages/contracts", pipeline_df)
        self.assertIn("COPY --chown=10001:10001 db ./db", pipeline_df)
        if shutil.which("node"):
            self.assertEqual(
                subprocess.run(["node", "--check", str(DOCKER_ROOT / "api-entrypoint.mjs")], check=False).returncode,
                0,
            )
        web_conf = (DOCKER_ROOT / "nginx-web.conf").read_text(encoding="utf-8")
        self.assertIn("try_files $uri $uri/ /index.html;", web_conf)
        self.assertIn("application/wasm", web_conf)
        self.assertIn("location = /metrics", web_conf)

        # 2) Every YAML under deploy/k8s must parse cleanly
        yaml_files = sorted(K8S_ROOT.rglob("*.yaml"))
        self.assertGreaterEqual(len(yaml_files), 18)
        for yf in yaml_files:
            docs = _load_yaml_docs(yf.read_text(encoding="utf-8"))
            self.assertTrue(docs, f"{yf} rendered empty YAML")

        base_cm = _load_yaml_docs((K8S_ROOT / "base" / "configmap.yaml").read_text(encoding="utf-8"))[0]
        self.assertEqual(base_cm["data"]["LAKE_ROOT"], "/app/.local-lake")
        api_dep = _load_yaml_docs((K8S_ROOT / "base" / "api-deployment.yaml").read_text(encoding="utf-8"))[0]
        api_pod_spec = api_dep["spec"]["template"]["spec"]
        api_container = api_pod_spec["containers"][0]
        self.assertTrue(api_container["securityContext"]["readOnlyRootFilesystem"])
        mount_paths = {m["mountPath"] for m in api_container["volumeMounts"]}
        self.assertIn("/app/.local-lake", mount_paths)
        self.assertIn("/tmp", mount_paths)
        volume_names = {v["name"] for v in api_pod_spec["volumes"]}
        self.assertIn("local-lake", volume_names)
        self.assertIn("tmp", volume_names)
        bg_api_docs = _load_yaml_docs(
            (K8S_ROOT / "components" / "blue-green" / "api-blue-green.yaml").read_text(encoding="utf-8")
        )
        for doc in bg_api_docs:
            bg_pod_spec = doc["spec"]["template"]["spec"]
            bg_container = bg_pod_spec["containers"][0]
            self.assertTrue(bg_container["securityContext"]["readOnlyRootFilesystem"])
            self.assertIn(
                "/app/.local-lake",
                {m["mountPath"] for m in bg_container["volumeMounts"]},
            )
            self.assertIn("local-lake", {v["name"] for v in bg_pod_spec["volumes"]})

        if not shutil.which("kubectl"):
            return

        # 3) Validate rendered Kustomize overlays (NO 3-node RollingUpdate deadlock!)
        for overlay_name, expected_ns, expected_min_replicas in (
            ("preview", "bi-preview", 2),
            ("prod", "bi-prod", 3),
        ):
            rendered = subprocess.check_output(
                ["kubectl", "kustomize", str(K8S_ROOT / "overlays" / overlay_name)],
                text=True,
                timeout=30,
            )
            docs = _load_yaml_docs(rendered)
            deployments = [d for d in docs if d.get("kind") == "Deployment"]
            pdbs = [d for d in docs if d.get("kind") == "PodDisruptionBudget"]
            ingresses = [d for d in docs if d.get("kind") == "Ingress"]
            cms = [d for d in docs if d.get("kind") == "ConfigMap"]
            pvcs = [d for d in docs if d.get("kind") == "PersistentVolumeClaim"]
            self.assertGreaterEqual(len(deployments), 2)
            self.assertGreaterEqual(len(pdbs), 2)
            self.assertEqual(len(ingresses), 1)
            # Addendum #3: exact TOS Object Storage & CONTROL_PLANE_AUTO_MIGRATE=false + app-base-pg-backups PVC
            app_cm = next(c for c in cms if c["metadata"]["name"] == "app-base-config")
            self.assertEqual(app_cm["data"]["CONTROL_PLANE_AUTO_MIGRATE"], "false")
            self.assertEqual(app_cm["data"]["OBJECT_STORAGE_DRIVER"], "tos")
            self.assertEqual(app_cm["data"]["OBJECT_STORAGE_ENDPOINT"], "https://s3.example.internal")
            self.assertEqual(app_cm["data"]["OBJECT_STORAGE_SIGNING_SERVICE"], "s3")
            self.assertEqual(app_cm["data"]["OBJECT_STORAGE_ADDRESSING_STYLE"], "virtual-hosted")
            self.assertEqual(
                app_cm["data"]["VICTORIA_METRICS_ENDPOINT"],
                "http://vm-single.observability.svc.cluster.local:8428",
            )
            pg_backup_pvc = next(p for p in pvcs if p["metadata"]["name"] == "app-base-pg-backups")
            expected_pvc_size = "5Gi" if overlay_name == "preview" else "20Gi"
            self.assertEqual(pg_backup_pvc["spec"]["resources"]["requests"]["storage"], expected_pvc_size)
            ing_path_entries = {p["path"]: p for p in ingresses[0]["spec"]["rules"][0]["http"]["paths"]}
            for required_path in ("/api", "/mcp", "/agent-guide", "/slices", "/healthz", "/readyz", "/"):
                self.assertIn(required_path, ing_path_entries)
            # Wave D Traefik v3 priority tie fix: /readyz and /healthz MUST use pathType: Prefix
            self.assertEqual(ing_path_entries["/readyz"]["pathType"], "Prefix")
            self.assertEqual(ing_path_entries["/healthz"]["pathType"], "Prefix")

            for pdb in pdbs:
                self.assertEqual(pdb["metadata"]["namespace"], expected_ns)
                self.assertGreaterEqual(pdb["spec"]["minAvailable"], 1)

            for dep in deployments:
                self.assertEqual(dep["metadata"]["namespace"], expected_ns)
                self.assertGreaterEqual(dep["spec"]["replicas"], expected_min_replicas)
                strat = dep["spec"]["strategy"]
                self.assertEqual(strat["type"], "RollingUpdate")
                self.assertEqual(strat["rollingUpdate"]["maxUnavailable"], 0)
                self.assertEqual(strat["rollingUpdate"]["maxSurge"], 1)

                tpl = dep["spec"]["template"]
                ann = tpl["metadata"]["annotations"]
                self.assertEqual(ann.get("prometheus.io/scrape"), "true")

                pod_spec = tpl["spec"]
                self.assertEqual(pod_spec["terminationGracePeriodSeconds"], 30)
                anti = pod_spec["affinity"]["podAntiAffinity"]
                self.assertIn("kubernetes.io/hostname", json.dumps(anti))
                # Must NOT use hard requiredDuringSchedulingIgnoredDuringExecution (which deadlocks 3-node maxSurge=1)
                self.assertNotIn("requiredDuringSchedulingIgnoredDuringExecution", anti)
                if overlay_name == "prod":
                    spreads = pod_spec["topologySpreadConstraints"]
                    self.assertEqual(spreads[0]["maxSkew"], 1)
                    self.assertEqual(spreads[0]["topologyKey"], "kubernetes.io/hostname")
                    self.assertEqual(spreads[0]["whenUnsatisfiable"], "DoNotSchedule")

                container = pod_spec["containers"][0]
                self.assertTrue(container["image"].startswith("registry.example.internal/app-base/"))
                self.assertIn("readinessProbe", container)
                self.assertIn("livenessProbe", container)
                self.assertIn("preStop", container["lifecycle"])
                env_by_name = {e["name"]: e for e in container.get("env", [])}
                self.assertIn("secretKeyRef", env_by_name["SENTRY_DSN"]["valueFrom"])
                self.assertIn("secretKeyRef", env_by_name["GLITCHTIP_DSN"]["valueFrom"])

        # 4) Blue/Green prod overlay: unslotted Deployments deleted, all 4 slotted Deployments have replicas=3 & GlitchTip secretKeyRef
        bg_docs = _load_yaml_docs(
            subprocess.check_output(["kubectl", "kustomize", str(K8S_ROOT / "overlays" / "prod-blue-green")], text=True, timeout=30)
        )
        bg_pvcs = [d for d in bg_docs if d.get("kind") == "PersistentVolumeClaim"]
        bg_backup_pvc = next(p for p in bg_pvcs if p["metadata"]["name"] == "app-base-pg-backups")
        self.assertEqual(bg_backup_pvc["spec"]["resources"]["requests"]["storage"], "20Gi")
        bg_prev_docs = _load_yaml_docs(
            subprocess.check_output(["kubectl", "kustomize", str(K8S_ROOT / "overlays" / "preview-blue-green")], text=True, timeout=30)
        )
        bg_prev_pvc = next(
            p for p in bg_prev_docs
            if p.get("kind") == "PersistentVolumeClaim" and p["metadata"]["name"] == "app-base-pg-backups"
        )
        self.assertEqual(bg_prev_pvc["spec"]["resources"]["requests"]["storage"], "5Gi")
        bg_deps = [d for d in bg_docs if d.get("kind") == "Deployment"]
        bg_names = {d["metadata"]["name"] for d in bg_deps}
        self.assertEqual(
            bg_names,
            {"app-base-api-blue", "app-base-api-green", "app-base-web-blue", "app-base-web-green"},
        )
        for dep in bg_deps:
            self.assertEqual(dep["spec"]["replicas"], 3)
            c = dep["spec"]["template"]["spec"]["containers"][0]
            env_names = {e["name"] for e in c.get("env", [])}
            self.assertIn("SENTRY_DSN", env_names)
            self.assertIn("GLITCHTIP_DSN", env_names)
            self.assertIn("resources", c)

        # 5) Standalone `status` and `bi-etl` namespaces (LAKE_ROOT=/data/lake + bi-lake-pvc)
        status_docs = _load_yaml_docs(
            subprocess.check_output(["kubectl", "kustomize", str(K8S_ROOT / "namespaces" / "status")], text=True, timeout=30)
        )
        status_deps = [d for d in status_docs if d.get("kind") == "Deployment"]
        self.assertEqual(len(status_deps), 1)
        self.assertEqual(status_deps[0]["metadata"]["namespace"], "status")

        etl_docs = _load_yaml_docs(
            subprocess.check_output(["kubectl", "kustomize", str(K8S_ROOT / "namespaces" / "bi-etl")], text=True, timeout=30)
        )
        etl_pvcs = [d for d in etl_docs if d.get("kind") == "PersistentVolumeClaim"]
        etl_cms = [d for d in etl_docs if d.get("kind") == "ConfigMap"]
        etl_cjs = [d for d in etl_docs if d.get("kind") == "CronJob"]
        self.assertEqual(len(etl_pvcs), 1)
        self.assertEqual(etl_pvcs[0]["metadata"]["name"], "bi-lake-pvc")
        self.assertEqual(etl_cms[0]["data"]["LAKE_ROOT"], "/data/lake")
        self.assertEqual(etl_cms[0]["data"]["BI_DATA_SOURCE"], "feishu-bitable")
        self.assertEqual(
            etl_cms[0]["data"]["VICTORIA_METRICS_ENDPOINT"],
            "http://vm-single.observability.svc.cluster.local:8428",
        )
        self.assertEqual(etl_cms[0]["data"]["OBJECT_STORAGE_DRIVER"], "tos")
        self.assertEqual(etl_cms[0]["data"]["OBJECT_STORAGE_ENDPOINT"], "https://s3.example.internal")
        self.assertEqual(etl_cms[0]["data"]["OBJECT_STORAGE_SIGNING_SERVICE"], "s3")
        self.assertEqual(etl_cms[0]["data"]["OBJECT_STORAGE_ADDRESSING_STYLE"], "virtual-hosted")
        report_push_cj = next(c for c in etl_cjs if c["metadata"]["name"] == "app-base-report-push")
        self.assertIs(report_push_cj["spec"].get("suspend"), True)

        # 6) Validate deploy/k8s/cluster-ha/ bundle and deploy/k8s/components/cnpg-postgres/ component via kubectl kustomize
        cluster_ha_docs = _load_yaml_docs(
            subprocess.check_output(["kubectl", "kustomize", str(K8S_ROOT / "cluster-ha")], text=True, timeout=30)
        )
        hcc = next(d for d in cluster_ha_docs if d.get("kind") == "HelmChartConfig")
        self.assertEqual(hcc["apiVersion"], "helm.cattle.io/v1")
        self.assertEqual(hcc["metadata"]["name"], "traefik")
        self.assertEqual(hcc["metadata"]["namespace"], "kube-system")
        traefik_vals = _load_yaml_docs(hcc["spec"]["valuesContent"])[0]
        self.assertEqual(traefik_vals["deployment"]["replicas"], 3)
        self.assertIs(traefik_vals["podDisruptionBudget"]["enabled"], True)
        self.assertEqual(traefik_vals["podDisruptionBudget"]["minAvailable"], 1)
        self.assertEqual(traefik_vals["topologySpreadConstraints"][0]["maxSkew"], 1)
        self.assertEqual(traefik_vals["topologySpreadConstraints"][0]["topologyKey"], "kubernetes.io/hostname")
        self.assertEqual(traefik_vals["topologySpreadConstraints"][0]["whenUnsatisfiable"], "DoNotSchedule")
        self.assertEqual(traefik_vals["topologySpreadConstraints"][0]["nodeAffinityPolicy"], "Honor")
        self.assertEqual(traefik_vals["topologySpreadConstraints"][0]["nodeTaintsPolicy"], "Honor")
        self.assertIn("preferredDuringSchedulingIgnoredDuringExecution", traefik_vals["affinity"]["podAntiAffinity"])

        coredns_pdb = next(d for d in cluster_ha_docs if d.get("kind") == "PodDisruptionBudget")
        self.assertEqual(coredns_pdb["metadata"]["name"], "coredns-pdb")
        self.assertEqual(coredns_pdb["metadata"]["namespace"], "kube-system")
        self.assertEqual(coredns_pdb["spec"]["minAvailable"], 1)
        self.assertEqual(coredns_pdb["spec"]["selector"]["matchLabels"]["k8s-app"], "kube-dns")

        # Validate opt-in CNPG 3-instance HA component enabled on top of prod overlay
        with tempfile.TemporaryDirectory() as cnpg_td:
            stage_k8s = Path(cnpg_td) / "k8s"
            shutil.copytree(K8S_ROOT, stage_k8s)
            test_overlay = stage_k8s / "overlays" / "prod-cnpg-test"
            test_overlay.mkdir()
            (test_overlay / "kustomization.yaml").write_text(
                "apiVersion: kustomize.config.k8s.io/v1beta1\n"
                "kind: Kustomization\n"
                "namespace: bi-prod\n"
                "resources:\n"
                "  - ../prod\n"
                "components:\n"
                "  - ../../components/cnpg-postgres\n",
                encoding="utf-8",
            )
            cnpg_docs = _load_yaml_docs(
                subprocess.check_output(["kubectl", "kustomize", str(test_overlay)], text=True, timeout=30)
            )
            cnpg_clusters = [d for d in cnpg_docs if d.get("apiVersion") == "postgresql.cnpg.io/v1" and d.get("kind") == "Cluster"]
            self.assertEqual(len(cnpg_clusters), 1)
            c_spec = cnpg_clusters[0]["spec"]
            self.assertEqual(cnpg_clusters[0]["metadata"]["name"], "app-base-pg")
            self.assertEqual(cnpg_clusters[0]["metadata"]["namespace"], "bi-prod")
            self.assertEqual(c_spec["instances"], 3)
            self.assertEqual(c_spec["imageName"], "ghcr.io/cloudnative-pg/postgresql:16.16-minimal-bookworm")
            self.assertEqual(c_spec["storage"]["size"], "20Gi")
            self.assertEqual(c_spec["storage"]["storageClass"], "local-path")
            self.assertIs(c_spec["affinity"]["enablePodAntiAffinity"], True)
            self.assertEqual(c_spec["affinity"]["topologyKey"], "kubernetes.io/hostname")
            self.assertEqual(c_spec["affinity"]["podAntiAffinityType"], "required")
            self.assertEqual(c_spec["postgresql"]["synchronous"]["method"], "any")
            self.assertEqual(c_spec["postgresql"]["synchronous"]["number"], 1)
            self.assertEqual(c_spec["postgresql"]["synchronous"]["dataDurability"], "preferred")
            self.assertEqual(c_spec["primaryUpdateStrategy"], "unsupervised")
            self.assertIs(c_spec["enableSuperuserAccess"], True)
            self.assertIs(c_spec["enablePDB"], True)
            # CNPG manages its own primary/replica PDBs — ensure no manual conflicting PG PDB exists
            pg_pdbs = [
                d for d in cnpg_docs
                if d.get("kind") == "PodDisruptionBudget" and "pg" in str(d.get("metadata", {}).get("name", ""))
            ]
            self.assertEqual(pg_pdbs, [])

        # 7) Addendum #2: validate deploy/k8s/base/db-migrate-job.yaml (app-base-db-admin + app-base-pg-backups + pg_dump initContainer)
        db_job_docs = _load_yaml_docs((K8S_ROOT / "base" / "db-migrate-job.yaml").read_text(encoding="utf-8"))
        self.assertEqual(len(db_job_docs), 1)
        db_job = db_job_docs[0]
        self.assertEqual(db_job["kind"], "Job")
        pod_spec = db_job["spec"]["template"]["spec"]
        init_c = pod_spec["initContainers"][0]
        main_c = pod_spec["containers"][0]
        init_cmd = " ".join(init_c["command"])
        self.assertIn("pg_dump", init_cmd)
        self.assertIn("--format=custom", init_cmd)
        self.assertIn("PGHOST", init_cmd)
        self.assertIn("PGPASSWORD", init_cmd)
        main_cmd = " ".join(main_c["command"])
        self.assertIn("/app/db/domain-migrations", main_cmd)
        self.assertIn("MIGRATION_DATABASE_URL", init_cmd)
        self.assertIn("MIGRATION_DATABASE_URL", main_cmd)
        self.assertEqual(init_c["env"][0]["valueFrom"]["secretKeyRef"]["name"], "app-base-db-admin")
        self.assertEqual(main_c["env"][0]["valueFrom"]["secretKeyRef"]["name"], "app-base-db-admin")
        for c_env in (init_c["env"], main_c["env"]):
            by_name = {e["name"]: e["valueFrom"]["secretKeyRef"] for e in c_env}
            self.assertIn("CONTROL_PLANE_ADMIN_PG_URL", by_name)
            self.assertIn("MIGRATION_DATABASE_URL", by_name)
            self.assertEqual(by_name["CONTROL_PLANE_ADMIN_PG_URL"]["name"], "app-base-db-admin")
            self.assertIs(by_name["CONTROL_PLANE_ADMIN_PG_URL"].get("optional"), True)
            self.assertEqual(by_name["MIGRATION_DATABASE_URL"]["name"], "app-base-db-admin")
            self.assertIs(by_name["MIGRATION_DATABASE_URL"].get("optional"), True)
        self.assertEqual(pod_spec["volumes"][0]["persistentVolumeClaim"]["claimName"], "app-base-pg-backups")
        grants_sql = (REPO_ROOT / "db" / "domain-migrations" / "0002_domain_triples_grants.sql").read_text(encoding="utf-8")
        self.assertIn("GRANT USAGE ON SCHEMA domain_oltp TO app_domain_rw", grants_sql)
        self.assertIn("GRANT SELECT, INSERT, UPDATE, DELETE ON domain_oltp.entity_triples TO app_domain_rw", grants_sql)
        self.assertIn("REVOKE ALL PRIVILEGES ON domain_oltp.entity_triples FROM PUBLIC", grants_sql)
        self.assertEqual(len(etl_cjs), 2)
        for cj in etl_cjs:
            self.assertEqual(cj["metadata"]["namespace"], "bi-etl")
            tpl_meta = cj["spec"]["jobTemplate"]["spec"]["template"]["metadata"]
            self.assertEqual(tpl_meta["annotations"]["prometheus.io/scrape"], "false")
            args = cj["spec"]["jobTemplate"]["spec"]["template"]["spec"]["containers"][0]["args"]
            self.assertIn("--lake-root", args)
            self.assertIn("/data/lake", args)

    def test_08_deploy_layout_and_cli_help_parity(self) -> None:
        for rel_path in (
            "scripts/cbictl",
            "deploy/docker/Dockerfile.api",
            "deploy/docker/api-entrypoint.mjs",
            "deploy/docker/Dockerfile.web",
            "deploy/docker/nginx-web.conf",
            "deploy/docker/Dockerfile.pipeline",
            "deploy/docker/Dockerfile.status-page",
            "deploy/docker/nginx-status.conf",
            "deploy/k8s/base",
            "deploy/k8s/base/db-migrate-job.yaml",
            "deploy/k8s/base/pg-backups-pvc.yaml",
            "deploy/k8s/overlays/preview",
            "deploy/k8s/overlays/prod",
            "deploy/k8s/overlays/preview-blue-green",
            "deploy/k8s/overlays/prod-blue-green",
            "deploy/k8s/components/blue-green",
            "deploy/k8s/components/cnpg-postgres",
            "deploy/k8s/cluster-ha",
            "deploy/k8s/namespaces/status",
            "deploy/k8s/namespaces/bi-etl",
        ):
            self.assertTrue((REPO_ROOT / rel_path).exists(), f"Deploy asset path missing in repo: {rel_path}")

        with tempfile.TemporaryDirectory() as raw_td:
            home = Path(raw_td) / "h"
            top_help = self._run_cli(["help"], home=home).stdout
            for subcmd in ("help", "env", "build", "deploy", "upgrade", "rollback", "release", "publish", "db", "status", "verify"):
                self.assertIn(subcmd, top_help)
            deploy_help = self._run_cli(["help", "deploy"], home=home).stdout
            for flag in ("--env", "--home", "--json", "--dry-run", "--yes", "--reason", "--to-slot", "--scope", "--build-manifest", "--db-migrate-manifest", "--receipt-out"):
                self.assertIn(flag, deploy_help)
            build_help = self._run_cli(["help", "build"], home=home).stdout
            for flag in ("--component", "--registry", "--tag", "--builder", "--platform", "--manifest-out", "--dry-run", "--yes", "--reason"):
                self.assertIn(flag, build_help)
            verify_help = self._run_cli(["help", "verify"], home=home).stdout
            for flag in ("--expected-digest", "--build-manifest", "--harbor-verify", "--harbor-registry", "--harbor-project-id", "--resolve-ip", "--ca-file"):
                self.assertIn(flag, verify_help)
            status_help = self._run_cli(["help", "status"], home=home).stdout
            for flag in ("--resolve-ip", "--ca-file"):
                self.assertIn(flag, status_help)
            db_rb_help = self._run_cli(["help", "db", "rollback"], home=home).stdout
            for flag in ("--backup-id", "--confirm-data-loss", "--yes", "--reason"):
                self.assertIn(flag, db_rb_help)

    def test_10_semantic_release_changelog_and_harbor_v2_publish(self) -> None:
        with _MockRegistryV2Server(require_bearer=True) as harbor, _MockRegistryV2Server(require_bearer=False) as internal, tempfile.TemporaryDirectory() as raw_td:
            td = Path(raw_td)
            home = td / "cbictl-home"

            # 1) Conventional Commits -> patch / minor / major derivation + CHANGELOG.md + release-manifest.json
            for label, commits, expected_ver, expected_bump in (
                ("patch", [{"sha": "1111111", "subject": "fix(api): guard null pointer"}], "1.2.4", "patch"),
                ("minor", [{"sha": "2222222", "subject": "feat(web): add drilldown export"}], "1.3.0", "minor"),
                ("major", [{"sha": "3333333", "subject": "feat(auth)!: drop legacy cookie", "body": "BREAKING CHANGE: new cookie format"}], "2.0.0", "major"),
            ):
                cf = td / f"commits-{label}.json"
                cf.write_text(json.dumps(commits), encoding="utf-8")
                rel_dry = self._run_cli(
                    ["release", "--base-version", "1.2.3", "--commits-file", str(cf), "--dry-run", "--json"],
                    home=home,
                )
                self.assertEqual(rel_dry.returncode, 0, rel_dry.stderr)
                obj = json.loads(rel_dry.stdout)
                self.assertEqual(obj["version"], expected_ver)
                self.assertEqual(obj["bump"], expected_bump)
                self.assertEqual(obj["registries"]["harbor"]["registry"], "registry.example.internal/app-base")
                self.assertEqual(obj["registries"]["harbor"]["project_id"], 1)
                self.assertFalse(obj["github_artifact_upload"])
                self.assertFalse(obj["github_repo_variables_used"])

            # Live release writes CHANGELOG.md and release-manifest.json
            cf_live = td / "commits-minor.json"
            cl_out = td / "CHANGELOG.md"
            rm_out = td / "release-manifest.json"
            rel_live = self._run_cli(
                [
                    "release", "--env", "prod", "--base-version", "1.2.3",
                    "--commits-file", str(cf_live),
                    "--changelog-out", str(cl_out), "--manifest-out", str(rm_out),
                    "--yes", "--reason", "cut v1.3.0", "--json",
                ],
                home=home,
            )
            self.assertEqual(rel_live.returncode, 0, rel_live.stderr)
            self.assertTrue(cl_out.is_file())
            self.assertIn("## v1.3.0", cl_out.read_text(encoding="utf-8"))
            self.assertTrue(rm_out.is_file())
            self.assertEqual(json.loads(rm_out.read_text(encoding="utf-8"))["version"], "1.3.0")

            # 2) Pure stdlib Registry v2 OCI archive push to BOTH internal & Bearer-authenticated Harbor
            archive, expected_digest = _make_sample_oci_archive(td)
            # Without Harbor password, live push fails closed (exit 2)
            no_cred = self._run_cli(
                [
                    "publish", "--target", "harbor", "--component", "api",
                    "--harbor-registry", f"{harbor.address}/app-base", "--harbor-project-id", "1",
                    "--tag", "v1.3.0", "--archive", str(archive),
                    "--yes", "--reason", "no creds", "--json",
                ],
                home=home,
            )
            self.assertEqual(no_cred.returncode, 2)

            pub_both = self._run_cli(
                [
                    "publish", "--target", "both", "--component", "api",
                    "--registry", f"{internal.address}/app-base",
                    "--harbor-registry", f"{harbor.address}/app-base", "--harbor-project-id", "1",
                    "--tag", "v1.3.0", "--archive", str(archive),
                    "--yes", "--reason", "publish v1.3.0", "--json",
                ],
                home=home,
                extra_env={"CBICTL_HARBOR_USER": "robot$cbi", "CBICTL_HARBOR_PASSWORD": "harbor-secret-pwd"},
            )
            self.assertEqual(pub_both.returncode, 0, pub_both.stderr)
            pub_obj = json.loads(pub_both.stdout)
            self.assertEqual(pub_obj["manifest_digest"], expected_digest)
            self.assertEqual(len(pub_obj["targets"]), 2)
            self.assertTrue(all(t["verified"] for t in pub_obj["targets"]))
            self.assertNotIn("harbor-secret-pwd", pub_both.stdout)

            # Re-pushing identical digest is idempotent
            pub_idem = self._run_cli(
                [
                    "publish", "--target", "harbor", "--component", "api",
                    "--harbor-registry", f"{harbor.address}/app-base", "--harbor-project-id", "1",
                    "--tag", "v1.3.0", "--archive", str(archive),
                    "--yes", "--reason", "idempotent check", "--json",
                ],
                home=home,
                extra_env={"CBICTL_HARBOR_USER": "robot$cbi", "CBICTL_HARBOR_PASSWORD": "harbor-secret-pwd"},
            )
            self.assertEqual(pub_idem.returncode, 0, pub_idem.stderr)
            self.assertTrue(json.loads(pub_idem.stdout)["targets"][0]["idempotent"])

            # Cross-registry replication of OCI Image Index (multi-arch BuildKit manifest list) with --dest-tag SemVer!
            child_cfg = json.dumps({"architecture": "amd64", "os": "linux"}).encode("utf-8")
            child_cfg_d = f"sha256:{hashlib.sha256(child_cfg).hexdigest()}"
            child_layer = b"multiarch-layer-bytes"
            child_layer_d = f"sha256:{hashlib.sha256(child_layer).hexdigest()}"
            child_manifest = json.dumps({
                "schemaVersion": 2,
                "mediaType": "application/vnd.oci.image.manifest.v1+json",
                "config": {"mediaType": "application/vnd.oci.image.config.v1+json", "digest": child_cfg_d, "size": len(child_cfg)},
                "layers": [{"mediaType": "application/vnd.oci.image.layer.v1.tar+gzip", "digest": child_layer_d, "size": len(child_layer)}],
            }).encode("utf-8")
            child_manifest_d = f"sha256:{hashlib.sha256(child_manifest).hexdigest()}"
            index_manifest = json.dumps({
                "schemaVersion": 2,
                "mediaType": "application/vnd.oci.image.index.v1+json",
                "manifests": [{"mediaType": "application/vnd.oci.image.manifest.v1+json", "digest": child_manifest_d, "size": len(child_manifest)}],
            }).encode("utf-8")
            index_d = f"sha256:{hashlib.sha256(index_manifest).hexdigest()}"
            internal.blobs[child_cfg_d] = child_cfg
            internal.blobs[child_layer_d] = child_layer
            internal.manifests[("app-base/api", child_manifest_d)] = (child_manifest_d, "application/vnd.oci.image.manifest.v1+json", child_manifest)
            internal.manifests[("app-base/api", "sha-multiarch")] = (index_d, "application/vnd.oci.image.index.v1+json", index_manifest)

            pub_idx = self._run_cli(
                [
                    "publish", "--target", "harbor", "--component", "api",
                    "--registry", f"{internal.address}/app-base",
                    "--harbor-registry", f"{harbor.address}/app-base", "--harbor-project-id", "1",
                    "--tag", "sha-multiarch", "--dest-tag", "v1.3.0-idx",
                    "--yes", "--reason", "sync oci index", "--json",
                ],
                home=home,
                extra_env={"CBICTL_HARBOR_USER": "robot$cbi", "CBICTL_HARBOR_PASSWORD": "harbor-secret-pwd"},
            )
            self.assertEqual(pub_idx.returncode, 0, pub_idx.stderr)
            pub_idx_obj = json.loads(pub_idx.stdout)
            self.assertEqual(pub_idx_obj["tag"], "v1.3.0-idx")
            self.assertEqual(pub_idx_obj["targets"][0]["child_manifest_count"], 1)
            self.assertIn(("app-base/api", child_manifest_d), harbor.manifests)
            self.assertIn(("app-base/api", "v1.3.0-idx"), harbor.manifests)

    def test_11_db_status_backup_migrate_and_confirm_data_loss_rollback(self) -> None:
        with _MockOpsHttpServer() as srv, tempfile.TemporaryDirectory() as raw_td:
            td = Path(raw_td)
            home = td / "cbictl-home"
            env_file = self._write_env_file(td, base_url=srv.base_url)
            self.assertEqual(self._run_cli(["env", "create", "--env", "preview", "--file", str(env_file)], home=home).returncode, 0)
            pg_env, pg_log = _make_stub_pg_tools(td)

            # 1) db status shows all 11 pending migrations
            st1 = self._run_cli(["--env", "preview", "db", "status", "--json"], home=home, extra_env=pg_env)
            self.assertEqual(st1.returncode, 0, st1.stderr)
            st1_obj = json.loads(st1.stdout)
            self.assertGreaterEqual(st1_obj["pending_count"], 11)
            self.assertTrue(st1_obj["checksum_verified"])
            self.assertFalse(st1_obj["runtime_auto_migrate"])
            self.assertEqual(st1_obj["admin_secret_name"], "app-base-db-admin")
            self.assertEqual(st1_obj["backup_pvc"], "app-base-pg-backups")

            # 2) db migrate defaults to dry-run (zero pg_dump/psql writes)
            pg_log.unlink(missing_ok=True)
            mig_dry = self._run_cli(["--env", "preview", "db", "migrate", "--json"], home=home, extra_env=pg_env)
            self.assertEqual(mig_dry.returncode, 0, mig_dry.stderr)
            self.assertTrue(json.loads(mig_dry.stdout)["dry_run"])
            self.assertFalse(pg_log.exists())

            # 3) Live db migrate executes pg_dump --format=custom STRICTLY BEFORE applying SQL migrations!
            mig_live = self._run_cli(
                ["--env", "preview", "db", "migrate", "--yes", "--reason", "release migration", "--json"],
                home=home,
                extra_env=pg_env,
            )
            self.assertEqual(mig_live.returncode, 0, mig_live.stderr)
            mig_obj = json.loads(mig_live.stdout)
            backup_id = mig_obj["pre_migration_backup_id"]
            self.assertTrue(backup_id.startswith("pg-preview-"))
            self.assertTrue(mig_obj["db_schema_version"].startswith("0013_"))
            self.assertTrue(mig_obj["checksum_verified"])
            self.assertNotIn("adminpass999", mig_live.stdout)

            pg_calls = [json.loads(l) for l in pg_log.read_text(encoding="utf-8").splitlines()]
            dump_idx = next(i for i, c in enumerate(pg_calls) if c["tool"] == "pg_dump")
            insert_idx = next(i for i, c in enumerate(pg_calls) if c["tool"] == "psql" and "BEGIN;" in c["sql_head"])
            self.assertLess(dump_idx, insert_idx, "pg_dump --format=custom MUST execute BEFORE DDL migration!")
            self.assertIn("--format=custom", pg_calls[dump_idx]["argv"])
            # Verify discrete libpq env vars (NOT raw postgres:// URI in PGDATABASE!) & zero password in argv
            self.assertEqual(pg_calls[insert_idx]["pghost"], "db.internal")
            self.assertEqual(pg_calls[insert_idx]["pgport"], "5432")
            self.assertEqual(pg_calls[insert_idx]["pgdatabase"], "bi")
            self.assertEqual(pg_calls[insert_idx]["pguser"], "pg_migrator")
            self.assertNotIn("adminpass999", " ".join(pg_calls[dump_idx]["argv"]))

            # Persistent --backup-dir survives ephemeral --home deletion (CI PVC parity)
            pvc_dir = td / "pvc-backups"
            ephemeral_home = td / "ephemeral-home"
            self.assertEqual(self._run_cli(["env", "create", "--env", "preview", "--file", str(env_file)], home=ephemeral_home).returncode, 0)
            bk_pvc = self._run_cli(
                [
                    "--env", "preview", "db", "backup",
                    "--backup-id", "pg-preview-pvc-1",
                    "--backup-dir", str(pvc_dir),
                    "--yes", "--reason", "pvc test", "--json",
                ],
                home=ephemeral_home,
                extra_env=pg_env,
            )
            self.assertEqual(bk_pvc.returncode, 0, bk_pvc.stderr)
            shutil.rmtree(ephemeral_home)
            # Re-verify & reuse persisted backup from a brand new --home!
            new_home = td / "fresh-home"
            self.assertEqual(self._run_cli(["env", "create", "--env", "preview", "--file", str(env_file)], home=new_home).returncode, 0)
            mig_pvc = self._run_cli(
                [
                    "--env", "preview", "db", "migrate",
                    "--backup-id", "pg-preview-pvc-1",
                    "--backup-dir", str(pvc_dir),
                    "--yes", "--reason", "reuse pvc backup", "--json",
                ],
                home=new_home,
                extra_env=pg_env,
            )
            self.assertEqual(mig_pvc.returncode, 0, mig_pvc.stderr)
            self.assertEqual(json.loads(mig_pvc.stdout)["pre_migration_backup_id"], "pg-preview-pvc-1")

            # 4) Checksum drift detection fails closed (exit 1)!
            td_drift = td / "drift"
            td_drift.mkdir()
            drift_env, _ = _make_stub_pg_tools(td_drift, checksum_drift=True)
            st_drift = self._run_cli(["--env", "preview", "db", "status", "--json"], home=home, extra_env=drift_env)
            self.assertEqual(st_drift.returncode, 1)
            self.assertFalse(json.loads(st_drift.stdout)["checksum_verified"])
            mig_drift = self._run_cli(
                ["--env", "preview", "db", "migrate", "--yes", "--reason", "should fail on drift", "--json"],
                home=home,
                extra_env=drift_env,
            )
            self.assertEqual(mig_drift.returncode, 1)

            # 5) db rollback fail-closed guards (--backup-id, --confirm-data-loss, --yes, --reason ALL mandatory!)
            for bad_rb in (
                ["--env", "preview", "db", "rollback", "--yes", "--reason", "missing backup id"],
                ["--env", "preview", "db", "rollback", "--backup-id", backup_id, "--yes", "--reason", "missing confirm flag"],
                ["--env", "preview", "db", "rollback", "--backup-id", backup_id, "--confirm-data-loss", "--yes"],
                ["--env", "preview", "db", "rollback", "--backup-id", backup_id, "--confirm-data-loss", "--reason", "missing yes"],
            ):
                res = self._run_cli(bad_rb, home=home, extra_env=pg_env)
                self.assertEqual(res.returncode, 2, f"Expected fail-closed exit 2 for {bad_rb}")

            # Live db rollback succeeds ONLY when all 4 flags are provided
            rb_ok = self._run_cli(
                [
                    "--env", "preview", "db", "rollback",
                    "--backup-id", backup_id,
                    "--confirm-data-loss",
                    "--yes", "--reason", "INC-777 point-in-time restore",
                    "--json",
                ],
                home=home,
                extra_env=pg_env,
            )
            self.assertEqual(rb_ok.returncode, 0, rb_ok.stderr)
            rb_obj = json.loads(rb_ok.stdout)
            self.assertTrue(rb_obj["confirm_data_loss"])
            self.assertTrue(rb_obj["executed"])
            self.assertNotIn("adminpass999", rb_ok.stdout)

            # 6) Standard `cbictl rollback` NEVER invokes pg_restore (application/slot rollback ONLY!)
            stub_kubectl, _ = _make_stub_kubectl(td, active_slot="green")
            pg_log.unlink(missing_ok=True)
            app_rb = self._run_cli(
                ["--env", "preview", "rollback", "--yes", "--reason", "app-only rollback", "--json"],
                home=home,
                extra_env={"CBICTL_KUBECTL_BIN": str(stub_kubectl), **pg_env},
            )
            self.assertEqual(app_rb.returncode, 0, app_rb.stderr)
            self.assertFalse(pg_log.exists(), "Standard cbictl rollback MUST NEVER invoke pg_restore or mutate DB!")
            self.assertFalse(json.loads(app_rb.stdout)["details"]["db_rollback_performed"])

    def test_12_carbon_s2_015_pre_cutover_rollback_and_etl_scope_guards(self) -> None:
        with _MockOpsHttpServer() as srv, tempfile.TemporaryDirectory() as raw_td:
            td = Path(raw_td)
            home = td / "cbictl-home"
            env_file = self._write_env_file(
                td,
                base_url=srv.base_url,
                extra_lines=["CBI_STRATEGY=blue-green", "CBI_DEFAULT_SLOT=blue"],
            )
            self.assertEqual(self._run_cli(["env", "create", "--env", "preview", "--file", str(env_file)], home=home).returncode, 0)
            pg_env, _ = _make_stub_pg_tools(td)

            # 1) --scope etl rollback MUST fail closed (exit 2) rather than silently exiting 0
            for extra_args in (["--dry-run"], ["--yes", "--reason", "try etl rollback"]):
                etl_rb = self._run_cli(
                    ["--env", "preview", "rollback", "--scope", "etl", *extra_args, "--json"],
                    home=home,
                )
                self.assertEqual(etl_rb.returncode, 2, f"Expected exit 2 for etl rollback: {etl_rb.stdout} {etl_rb.stderr}")

            # 2) _load_latest_build_images includes all 4 components both without manifest AND after single-component build
            sys.path.insert(0, str(REPO_ROOT / "scripts" / "cbictl-lib"))
            from k8s import _load_latest_build_images

            fallback_imgs = _load_latest_build_images(home, "preview", "registry.example.internal", "app-base", None)
            self.assertEqual([i["component"] for i in fallback_imgs], ["api", "web", "pipeline", "status-page"])

            # Single-component build manifest (api only) must still backfill pipeline/web/status-page with explicit --image-tag!
            (home / "builds").mkdir(parents=True, exist_ok=True)
            (home / "builds" / "latest-preview.json").write_text(
                json.dumps(
                    {
                        "components": [
                            {
                                "component": "api",
                                "image": "registry.example.internal/app-base/api:preview-api1",
                                "tag": "preview-api1",
                                "digest": SAMPLE_DIGEST_API,
                            }
                        ]
                    }
                ),
                encoding="utf-8",
            )
            backfilled = _load_latest_build_images(home, "preview", "registry.example.internal", "app-base", "v1.2.3")
            self.assertEqual([i["component"] for i in backfilled], ["api", "web", "pipeline", "status-page"])
            pipe_entry = next(i for i in backfilled if i["component"] == "pipeline")
            self.assertEqual(pipe_entry["tag"], "v1.2.3")
            etl_pin_td = td / "etl_pin"
            etl_pin_td.mkdir()
            etl_pin_kubectl, etl_pin_log = _make_stub_kubectl(etl_pin_td)
            etl_pin_res = self._run_cli(
                ["--env", "preview", "deploy", "--scope", "etl", "--image-tag", "v1.2.3", "--yes", "--reason", "pin etl", "--json"],
                home=home,
                extra_env={"CBICTL_KUBECTL_BIN": str(etl_pin_kubectl)},
            )
            self.assertEqual(etl_pin_res.returncode, 0, etl_pin_res.stderr)
            etl_apply = next(
                e for e in (json.loads(l) for l in etl_pin_log.read_text(encoding="utf-8").splitlines())
                if "apply" in e["argv"] and "-k" in e["argv"]
            )
            self.assertIn("name: registry.example.internal/app-base/pipeline", etl_apply["staged_kustomization"])
            self.assertIn('newTag: "v1.2.3"', etl_apply["staged_kustomization"])

            # 3) Blue/Green pre-cutover failure + cross-scope receipt isolation
            bg_td = td / "bg_pre_cutover"
            bg_td.mkdir()
            bg_kubectl, bg_log = _make_stub_kubectl(
                bg_td,
                active_slot="blue",
                fail_rollout_status_target="deployment/app-base-api-green",
            )
            failed_up = self._run_cli(
                ["--env", "preview", "upgrade", "--yes", "--reason", "failing green standby", "--json"],
                home=home,
                extra_env={"CBICTL_KUBECTL_BIN": str(bg_kubectl), **pg_env},
            )
            self.assertEqual(failed_up.returncode, 1)
            latest_rec = json.loads((home / "receipts" / "latest-preview-app-deployment-receipt-v1.json").read_text(encoding="utf-8"))
            self.assertEqual(latest_rec["outcome"], "failed")
            self.assertTrue(latest_rec["details"]["apply_executed"])
            self.assertFalse(latest_rec["details"]["cutover_completed"])

            # Run an intervening --scope status deploy; per-scope receipts must prevent clobbering failed --scope app!
            st_inter = self._run_cli(
                ["--env", "preview", "deploy", "--scope", "status", "--yes", "--reason", "intervening status", "--json"],
                home=home,
                extra_env={"CBICTL_KUBECTL_BIN": str(bg_kubectl)},
            )
            self.assertEqual(st_inter.returncode, 0, st_inter.stderr)

            # Subsequent rollback --scope app MUST still scale down broken standby green instead of flipping Services onto green!
            bg_log.unlink(missing_ok=True)
            safe_rb = self._run_cli(
                ["--env", "preview", "rollback", "--yes", "--reason", "auto rollback pre-cutover", "--json"],
                home=home,
                extra_env={"CBICTL_KUBECTL_BIN": str(bg_kubectl), **pg_env},
            )
            self.assertEqual(safe_rb.returncode, 0, safe_rb.stderr)
            rb_rec = json.loads(safe_rb.stdout)
            self.assertEqual(rb_rec["slot"], "blue")
            self.assertEqual(rb_rec["details"]["rollback_mode"], "standby_cleanup_pre_cutover")
            self.assertEqual(rb_rec["details"]["scaled_down_slot"], "green")
            rb_calls = [json.loads(l)["argv"] for l in bg_log.read_text(encoding="utf-8").splitlines()]
            self.assertFalse(any("patch" in argv and "service" in argv for argv in rb_calls), "Must NOT flip Services onto broken standby!")
            self.assertTrue(any("scale" in argv and "deployment/app-base-api-green" in argv and "--replicas=0" in argv for argv in rb_calls))
            self.assertTrue(any("scale" in argv and "deployment/app-base-web-green" in argv and "--replicas=0" in argv for argv in rb_calls))

            # 3b) Live Rolling -> Blue/Green pre-cutover failure: rollback scales down broken green & skips rollout undo!
            r2bg_home = td / "r2bg-home"
            r2bg_env_file = self._write_env_file(td, base_url=srv.base_url, extra_lines=["CBI_STRATEGY=rolling"])
            self.assertEqual(self._run_cli(["env", "create", "--env", "preview", "--file", str(r2bg_env_file)], home=r2bg_home).returncode, 0)
            r2bg_td = td / "r2bg_pre_cutover"
            r2bg_td.mkdir()
            r2bg_kubectl, r2bg_log = _make_stub_kubectl(
                r2bg_td,
                active_slot=None,
                fail_rollout_status_target="deployment/app-base-api-green",
            )
            r2bg_fail = self._run_cli(
                ["--env", "preview", "upgrade", "--to-slot", "green", "--yes", "--reason", "rolling to green fail", "--json"],
                home=r2bg_home,
                extra_env={"CBICTL_KUBECTL_BIN": str(r2bg_kubectl), **pg_env},
            )
            self.assertEqual(r2bg_fail.returncode, 1)
            r2bg_log.unlink(missing_ok=True)
            r2bg_rb = self._run_cli(
                ["--env", "preview", "rollback", "--yes", "--reason", "cleanup failed green from rolling", "--json"],
                home=r2bg_home,
                extra_env={"CBICTL_KUBECTL_BIN": str(r2bg_kubectl), **pg_env},
            )
            self.assertEqual(r2bg_rb.returncode, 0, r2bg_rb.stderr)
            r2bg_obj = json.loads(r2bg_rb.stdout)
            self.assertEqual(r2bg_obj["slot"], "rolling")
            self.assertEqual(r2bg_obj["details"]["rollback_mode"], "standby_cleanup_pre_cutover")
            self.assertEqual(r2bg_obj["details"]["scaled_down_slot"], "green")
            r2bg_calls = [json.loads(l)["argv"] for l in r2bg_log.read_text(encoding="utf-8").splitlines()]
            self.assertFalse(any("undo" in argv for argv in r2bg_calls), "Must NOT rollout undo healthy rolling pods!")
            self.assertFalse(any("patch" in argv and "service" in argv for argv in r2bg_calls))
            self.assertTrue(any("scale" in argv and "deployment/app-base-api-green" in argv and "--replicas=0" in argv for argv in r2bg_calls))
            self.assertTrue(any("scale" in argv and "deployment/app-base-web-green" in argv and "--replicas=0" in argv for argv in r2bg_calls))

            # 4) Rolling pre-apply failure: upgrade fails during DB migration BEFORE kubectl apply -k
            roll_home = td / "roll-home"
            roll_env_file = self._write_env_file(td, base_url=srv.base_url, extra_lines=["CBI_STRATEGY=rolling"])
            self.assertEqual(self._run_cli(["env", "create", "--env", "preview", "--file", str(roll_env_file)], home=roll_home).returncode, 0)
            roll_td = td / "roll_pre_apply"
            roll_td.mkdir()
            roll_kubectl, roll_log = _make_stub_kubectl(roll_td, active_slot=None)
            drift_pg_env, _ = _make_stub_pg_tools(roll_td, checksum_drift=True)
            failed_roll = self._run_cli(
                ["--env", "preview", "upgrade", "--yes", "--reason", "fail before apply", "--json"],
                home=roll_home,
                extra_env={"CBICTL_KUBECTL_BIN": str(roll_kubectl), **drift_pg_env},
            )
            self.assertEqual(failed_roll.returncode, 1)
            roll_rec = json.loads((roll_home / "receipts" / "latest-preview-deployment-receipt-v1.json").read_text(encoding="utf-8"))
            self.assertFalse(roll_rec["details"]["apply_executed"])

            roll_log.unlink(missing_ok=True)
            noop_rb = self._run_cli(
                ["--env", "preview", "rollback", "--yes", "--reason", "auto rollback pre-apply", "--json"],
                home=roll_home,
                extra_env={"CBICTL_KUBECTL_BIN": str(roll_kubectl), **pg_env},
            )
            self.assertEqual(noop_rb.returncode, 0, noop_rb.stderr)
            noop_obj = json.loads(noop_rb.stdout)
            self.assertEqual(noop_obj["details"]["rollback_mode"], "noop_pre_apply_failure")
            self.assertTrue(noop_obj["details"]["rollout_undo_skipped"])
            noop_calls = [json.loads(l)["argv"] for l in roll_log.read_text(encoding="utf-8").splitlines()]
            self.assertFalse(any("undo" in argv for argv in noop_calls), "Must NOT run kubectl rollout undo when apply never executed!")

    def test_13_carbon_s2_016_022_023_domain_migrations_redaction_redirect_and_scanners(self) -> None:
        sys.path.insert(0, str(REPO_ROOT / "scripts" / "cbictl-lib"))
        from k8s import OperationalError
        from redact import extract_known_secrets, redact_text
        from release_ops import RegistryV2Client, _NoHttpsDowngradeRedirectHandler

        # 1) CARBON-S2-023: URL redaction with '@' inside DB password & standalone password scrubbing
        pg_at_url = "postgres://pg_migrator:p@ss@word!99@db.internal:5432/bi?sslmode=require"
        scrubbed_url = redact_text(
            f'connect failed for "{pg_at_url}" and raw p@ss@word!99 contact ops@example.com',
            extract_known_secrets({"CONTROL_PLANE_ADMIN_PG_URL": pg_at_url}),
        )
        self.assertNotIn("p@ss@word!99", scrubbed_url)
        self.assertNotIn("ss@word", scrubbed_url)
        self.assertIn("postgres://[REDACTED]@db.internal:5432/bi", scrubbed_url)
        self.assertIn("ops@example.com", scrubbed_url)

        # 2) CARBON-S2-023: RegistryV2Client refuses https -> http auth downgrade (Location, realm, and 3xx redirect)
        https_client = RegistryV2Client("HTTPS://registry.example.internal/app-base", username="robot", password="secret")
        self.assertEqual(https_client.scheme, "https")
        with self.assertRaises(OperationalError):
            https_client.request("PUT", "http://registry.example.internal/v2/app-base/api/blobs/uploads/1")
        with self.assertRaises(OperationalError):
            https_client._exchange_bearer_token('Bearer realm="http://registry.example.internal/service/token",service="reg"')
        import urllib.request as _urlreq

        redir_handler = _NoHttpsDowngradeRedirectHandler()
        orig_req = _urlreq.Request("https://registry.example.internal/v2/app-base/api/manifests/latest")
        with self.assertRaises(OperationalError):
            redir_handler.redirect_request(orig_req, None, 307, "Temporary Redirect", {}, "http://registry.example.internal/v2/other")

        # 3) CARBON-S2-016: db status & db migrate integrate db/domain-migrations/* with checksum tracking
        with _MockOpsHttpServer() as srv, tempfile.TemporaryDirectory() as raw_td:
            td = Path(raw_td)
            home = td / "cbictl-home"
            env_file = self._write_env_file(td, base_url=srv.base_url)
            self.assertEqual(self._run_cli(["env", "create", "--env", "preview", "--file", str(env_file)], home=home).returncode, 0)
            pg_env, _ = _make_stub_pg_tools(td)

            st_before = json.loads(
                self._run_cli(["--env", "preview", "db", "status", "--json"], home=home, extra_env=pg_env).stdout
            )
            self.assertIn("domain:0001_domain_triples", st_before["pending_migrations"])
            self.assertIn("domain:0002_domain_triples_grants", st_before["pending_migrations"])
            self.assertIn("domain:0003_domain_event_outbox", st_before["pending_migrations"])
            self.assertEqual(st_before["target_domain_schema_version"], "domain:0003_domain_event_outbox")

            mig_res = self._run_cli(
                ["--env", "preview", "db", "migrate", "--yes", "--reason", "apply control+domain migrations", "--json"],
                home=home,
                extra_env=pg_env,
            )
            self.assertEqual(mig_res.returncode, 0, mig_res.stderr)
            mig_obj = json.loads(mig_res.stdout)
            self.assertIn("domain:0001_domain_triples", mig_obj["applied_migrations"])
            self.assertIn("domain:0002_domain_triples_grants", mig_obj["applied_migrations"])
            self.assertIn("domain:0003_domain_event_outbox", mig_obj["applied_migrations"])
            self.assertEqual(mig_obj["domain_schema_version"], "domain:0003_domain_event_outbox")

            st_after = json.loads(
                self._run_cli(["--env", "preview", "db", "status", "--json"], home=home, extra_env=pg_env).stdout
            )
            self.assertEqual(st_after["pending_count"], 0)
            self.assertEqual(st_after["current_domain_schema_version"], "domain:0003_domain_event_outbox")

            # 4) CARBON-S2-023: check-no-prod-leakage.py scans deploy/ including Dockerfile.*
            leak_repo = td / "leak-repo"
            (leak_repo / "deploy" / "docker").mkdir(parents=True)
            fake_local_path = "/Users" + "/alice/secret.csv"
            (leak_repo / "deploy" / "docker" / "Dockerfile.test").write_text(
                f"FROM python:3.12-slim\n# bad path {fake_local_path}\n",
                encoding="utf-8",
            )
            scan_proc = subprocess.run(
                [sys.executable, str(REPO_ROOT / "scripts" / "check-no-prod-leakage.py"), "--repo-root", str(leak_repo), "--json"],
                capture_output=True,
                text=True,
                check=False,
                timeout=15,
            )
            self.assertEqual(scan_proc.returncode, 1)
            scan_payload = json.loads(scan_proc.stdout)
            self.assertTrue(any("deploy/docker/Dockerfile.test" in v for v in scan_payload["violations"]))

            # 5) CARBON-S2-022: apps/web/vite.config.ts resolveActiveWebDomain fails loud on malformed domain.manifest.json
            if shutil.which("bun"):
                bad_domains = td / "bad-domains"
                (bad_domains / "valid" / "web").mkdir(parents=True)
                (bad_domains / "valid" / "domain.manifest.json").write_text(
                    json.dumps({"domainId": "valid-app", "displayName": {"zh": "V", "en": "V"}}),
                    encoding="utf-8",
                )
                (bad_domains / "valid" / "web" / "index.tsx").write_text("export const p = {};\n", encoding="utf-8")
                (bad_domains / "broken" / "web").mkdir(parents=True)
                (bad_domains / "broken" / "domain.manifest.json").write_text("{not-json", encoding="utf-8")
                (bad_domains / "broken" / "web" / "index.tsx").write_text("export const p = {};\n", encoding="utf-8")
                vite_check = subprocess.run(
                    [
                        "bun",
                        "-e",
                        f"import {{ resolveActiveWebDomain }} from {json.dumps(str(REPO_ROOT / 'apps' / 'web' / 'vite.config.ts'))}; "
                        f"resolveActiveWebDomain('', {json.dumps(str(bad_domains))});",
                    ],
                    capture_output=True,
                    text=True,
                    check=False,
                    timeout=15,
                )
                self.assertNotEqual(vite_check.returncode, 0, "resolveActiveWebDomain MUST fail loud on malformed domain.manifest.json")
                self.assertIn("Malformed domain.manifest.json", vite_check.stderr + vite_check.stdout)

    def test_14_waved_pre01_pre02_cli_upgrades(self) -> None:
        with _MockOpsHttpServer() as srv, tempfile.TemporaryDirectory() as raw_td:
            td = Path(raw_td)
            home = td / "cbictl-home"

            # 1) PRE-01: MIGRATION_DATABASE_URL fallback + auto in-cluster kubectl exec on ClusterIP service
            kc = td / "kubeconfig.yaml"
            kc.write_text("apiVersion: v1\nkind: Config\n", encoding="utf-8")
            at_secret = "mig@pass@999"
            env_file = td / "preview-clusterip.env.k8s"
            env_file.write_text(
                "\n".join(
                    [
                        f"CBI_KUBECONFIG={kc}",
                        "CBI_CONTEXT=k3s-app-base",
                        "CBI_NAMESPACE=bi-preview",
                        "CBI_REGISTRY=registry.example.internal",
                        "CBI_REPLICAS=2",
                        f"CBI_APP_BASE_URL={srv.base_url}",
                        f"MIGRATION_DATABASE_URL=postgres://pg_migrator:{at_secret}@app-base-postgres.bi-preview.svc.cluster.local:5432/bi",
                    ]
                )
                + "\n",
                encoding="utf-8",
            )
            self.assertEqual(
                self._run_cli(["env", "create", "--env", "preview", "--file", str(env_file)], home=home).returncode,
                0,
            )
            stub_kubectl, klog = _make_stub_kubectl(td, include_postgres_pod=True)

            st_cluster = self._run_cli(
                ["--env", "preview", "db", "status", "--json"],
                home=home,
                extra_env={"CBICTL_KUBECTL_BIN": str(stub_kubectl)},
            )
            self.assertEqual(st_cluster.returncode, 0, st_cluster.stderr)
            st_obj = json.loads(st_cluster.stdout)
            self.assertTrue(st_obj["in_cluster_psql"])
            self.assertNotIn(at_secret, st_cluster.stdout)

            # Verify kubectl exec was invoked on discovered app-base-postgres-0 with ZERO password in argv!
            kcalls = [json.loads(l) for l in klog.read_text(encoding="utf-8").splitlines()]
            exec_call = next(c for c in kcalls if "exec" in c["argv"])
            self.assertIn("app-base-postgres-0", exec_call["argv"])
            self.assertNotIn(at_secret, " ".join(exec_call["argv"]))
            self.assertTrue(exec_call["stdin"].startswith(f"{at_secret}\n"))

            # Verify in-cluster pg_dump via kubectl exec writes non-empty verified custom dump
            bk_cluster = self._run_cli(
                [
                    "--env", "preview", "db", "backup",
                    "--in-cluster-psql", "--pg-pod", "app-base-postgres-0",
                    "--yes", "--reason", "in-cluster backup smoke", "--json",
                ],
                home=home,
                extra_env={"CBICTL_KUBECTL_BIN": str(stub_kubectl)},
            )
            self.assertEqual(bk_cluster.returncode, 0, bk_cluster.stderr)
            bk_obj = json.loads(bk_cluster.stdout)
            self.assertTrue(bk_obj["in_cluster_psql"])
            self.assertGreater(bk_obj["dump_bytes"], 0)
            self.assertNotIn(at_secret, bk_cluster.stdout)

            # 2) PRE-02: cbictl build --platform default linux/amd64, DOCKER_DEFAULT_PLATFORM, explicit override, & guard
            stub_docker, dlog = _make_stub_builder(td)
            b_default = self._run_cli(
                ["build", "--env", "preview", "--component", "api", "--builder", "docker", "--dry-run", "--json"],
                home=home,
                extra_env={"CBICTL_DOCKER_BIN": str(stub_docker)},
            )
            self.assertEqual(b_default.returncode, 0, b_default.stderr)
            b_def_obj = json.loads(b_default.stdout)
            self.assertEqual(b_def_obj["platform"], "linux/amd64")
            self.assertIn("--platform linux/amd64", b_def_obj["components"][0]["planned_commands"][0])

            b_env = self._run_cli(
                ["build", "--env", "preview", "--component", "api", "--builder", "docker", "--dry-run", "--json"],
                home=home,
                extra_env={"CBICTL_DOCKER_BIN": str(stub_docker), "DOCKER_DEFAULT_PLATFORM": "linux/arm64"},
            )
            self.assertEqual(b_env.returncode, 0, b_env.stderr)
            self.assertEqual(json.loads(b_env.stdout)["platform"], "linux/arm64")

            b_live = self._run_cli(
                [
                    "build", "--env", "preview", "--component", "api", "--builder", "docker",
                    "--platform", "linux/amd64,linux/arm64",
                    "--yes", "--reason", "multi-arch build", "--json",
                ],
                home=home,
                extra_env={"CBICTL_DOCKER_BIN": str(stub_docker)},
            )
            self.assertEqual(b_live.returncode, 0, b_live.stderr)
            self.assertEqual(json.loads(b_live.stdout)["platform"], "linux/amd64,linux/arm64")
            dcalls = [json.loads(l)["argv"] for l in dlog.read_text(encoding="utf-8").splitlines()]
            self.assertIn("--platform", dcalls[0])
            self.assertIn("linux/amd64,linux/arm64", dcalls[0])

            b_bad = self._run_cli(
                ["build", "--env", "preview", "--component", "api", "--platform", "--evil", "--dry-run", "--json"],
                home=home,
            )
            self.assertEqual(b_bad.returncode, 2)

    def test_15_cnpg_primary_discovery_cluster_ha_verify_and_resolve_ip(self) -> None:
        with _MockOpsHttpServer() as srv, tempfile.TemporaryDirectory() as raw_td:
            td = Path(raw_td)
            home = td / "cbictl-home"
            reg_host = f"127.0.0.1:{srv.port}"

            # 1) CNPG primary pod discovery (cnpg.io/instanceRole=primary + `-c postgres`) & -rw service support
            kc = td / "kubeconfig.yaml"
            kc.write_text("apiVersion: v1\nkind: Config\n", encoding="utf-8")
            cnpg_secret = "cnpg@admin@secret77"
            prod_env_file = td / "prod-cnpg.env.k8s"
            prod_env_file.write_text(
                "\n".join(
                    [
                        f"CBI_KUBECONFIG={kc}",
                        "CBI_CONTEXT=k3s-app-base",
                        "CBI_NAMESPACE=bi-prod",
                        f"CBI_REGISTRY={reg_host}",
                        "CBI_REPLICAS=3",
                        f"CBI_APP_BASE_URL=http://bi-resolve-test.example.internal:{srv.port}",
                        f"CBI_API_BASE_URL=http://bi-resolve-test.example.internal:{srv.port}",
                        f"CBI_STATUSPAGE_URL=http://status-resolve-test.example.internal:{srv.port}",
                        f"CBI_VICTORIAMETRICS_URL={srv.base_url}",
                        f"CONTROL_PLANE_ADMIN_PG_URL=postgres://bi_migrator:{cnpg_secret}@app-base-pg-rw.bi-prod.svc.cluster.local:5432/app_base",
                    ]
                )
                + "\n",
                encoding="utf-8",
            )
            self.assertEqual(
                self._run_cli(["env", "create", "--env", "prod", "--file", str(prod_env_file)], home=home).returncode,
                0,
            )

            healthy_cnpg = [
                {
                    "metadata": {"name": "app-base-pg", "namespace": "bi-prod"},
                    "spec": {
                        "instances": 3,
                        "imageName": "ghcr.io/cloudnative-pg/postgresql:16.16-minimal-bookworm",
                    },
                    "status": {
                        "instances": 3,
                        "readyInstances": 3,
                        "currentPrimary": "app-base-pg-2",
                        "phase": "Cluster in healthy state",
                    },
                }
            ]
            stub_kubectl, klog = _make_stub_kubectl(
                td,
                pod_image_api=f"{reg_host}/app-base/api:prod-abc",
                pod_digest_api=SAMPLE_DIGEST_API,
                pod_image_web=f"{reg_host}/app-base/web:prod-abc",
                pod_digest_web=SAMPLE_DIGEST_WEB,
                include_postgres_pod=True,
                include_cnpg_pods=True,
                cnpg_clusters=healthy_cnpg,
                kube_system_ha={"traefik": [3, 3], "coredns": [3, 3]},
            )

            # db status discovers CNPG primary (app-base-pg-2, NOT replica app-base-pg-1) and uses `-c postgres`
            db_st = self._run_cli(
                ["--env", "prod", "db", "status", "--json"],
                home=home,
                extra_env={"CBICTL_KUBECTL_BIN": str(stub_kubectl)},
            )
            self.assertEqual(db_st.returncode, 0, db_st.stderr)
            db_st_obj = json.loads(db_st.stdout)
            self.assertTrue(db_st_obj["in_cluster_psql"])
            self.assertEqual(db_st_obj["pg_pod"], "app-base-pg-2")
            self.assertEqual(db_st_obj["pg_container"], "postgres")
            self.assertNotIn(cnpg_secret, db_st.stdout)

            kcalls = [json.loads(l) for l in klog.read_text(encoding="utf-8").splitlines()]
            exec_call = next(c for c in kcalls if "exec" in c["argv"])
            c_idx = exec_call["argv"].index("-c")
            self.assertEqual(exec_call["argv"][c_idx + 1], "postgres")
            self.assertIn("app-base-pg-2", exec_call["argv"])
            self.assertNotIn("app-base-pg-1", exec_call["argv"])
            self.assertIn("app-base-pg-rw.bi-prod.svc.cluster.local", exec_call["argv"])
            self.assertNotIn(cnpg_secret, " ".join(exec_call["argv"]))

            # db backup + db rollback on CNPG primary also target app-base-pg-2 with `-c postgres`
            klog.unlink(missing_ok=True)
            bk_res = self._run_cli(
                ["--env", "prod", "db", "backup", "--backup-id", "pg-prod-cnpg-1", "--yes", "--reason", "cnpg pre-cutover", "--json"],
                home=home,
                extra_env={"CBICTL_KUBECTL_BIN": str(stub_kubectl)},
            )
            self.assertEqual(bk_res.returncode, 0, bk_res.stderr)
            bk_calls = [json.loads(l) for l in klog.read_text(encoding="utf-8").splitlines()]
            dump_exec = next(c for c in bk_calls if "exec" in c["argv"] and "cbictl-pg-dump" in c["argv"])
            self.assertEqual(dump_exec["argv"][dump_exec["argv"].index("-c") + 1], "postgres")
            self.assertIn("app-base-pg-2", dump_exec["argv"])

            klog.unlink(missing_ok=True)
            rb_res = self._run_cli(
                [
                    "--env", "prod", "db", "rollback",
                    "--backup-id", "pg-prod-cnpg-1",
                    "--confirm-data-loss", "--yes", "--reason", "cnpg restore drill", "--json",
                ],
                home=home,
                extra_env={"CBICTL_KUBECTL_BIN": str(stub_kubectl)},
            )
            self.assertEqual(rb_res.returncode, 0, rb_res.stderr)
            rb_calls = [json.loads(l) for l in klog.read_text(encoding="utf-8").splitlines()]
            restore_exec = next(c for c in rb_calls if "exec" in c["argv"] and "cbictl-pg-restore" in c["argv"])
            self.assertEqual(restore_exec["argv"][restore_exec["argv"].index("-c") + 1], "postgres")
            self.assertIn("app-base-pg-2", restore_exec["argv"])

            # 2) Fail-closed when ONLY CNPG replicas exist (primary unavailable)
            td_no_primary = td / "cnpg_no_primary"
            td_no_primary.mkdir()
            no_primary_kubectl, _ = _make_stub_kubectl(
                td_no_primary,
                include_cnpg_pods=True,
                cnpg_only_replicas=True,
                include_postgres_pod=False,
            )
            st_no_primary = self._run_cli(
                ["--env", "prod", "db", "status", "--json"],
                home=home,
                extra_env={"CBICTL_KUBECTL_BIN": str(no_primary_kubectl)},
            )
            self.assertEqual(st_no_primary.returncode, 1)
            self.assertIn("primary", st_no_primary.stderr.lower())

            # 3) verify excludes CNPG + legacy Postgres pods from app-workload digest parity,
            #    inspects CNPG Cluster CRD + kube-system Traefik/CoreDNS HA, AND supports --resolve-ip!
            bm = td / "prod-build.json"
            bm.write_text(
                json.dumps(
                    {
                        "components": [
                            {"component": "api", "digest": SAMPLE_DIGEST_API},
                            {"component": "web", "digest": SAMPLE_DIGEST_WEB},
                        ]
                    }
                ),
                encoding="utf-8",
            )
            # Invalid --resolve-ip must fail closed (exit 2)
            bad_ip = self._run_cli(
                ["--env", "prod", "verify", "--resolve-ip", "not-an-ip", "--json"],
                home=home,
                extra_env={"CBICTL_KUBECTL_BIN": str(stub_kubectl)},
            )
            self.assertEqual(bad_ip.returncode, 2)

            # Valid --resolve-ip 127.0.0.1 connects directly to loopback while preserving Host header!
            srv.seen_hosts.clear()
            ver_ok = self._run_cli(
                ["--env", "prod", "verify", "--build-manifest", str(bm), "--resolve-ip", "127.0.0.1", "--json"],
                home=home,
                extra_env={"CBICTL_KUBECTL_BIN": str(stub_kubectl)},
            )
            self.assertEqual(ver_ok.returncode, 0, ver_ok.stdout + ver_ok.stderr)
            ver_obj = json.loads(ver_ok.stdout)
            self.assertTrue(ver_obj["ok"])
            self.assertEqual(ver_obj["resolve_ip"], "127.0.0.1")
            self.assertEqual(ver_obj["excluded_db_pod_count"], 4)  # 3 CNPG pods + 1 legacy postgres pod
            self.assertTrue(ver_obj["database"]["crd_present"])
            self.assertEqual(ver_obj["database"]["clusters"][0]["current_primary"], "app-base-pg-2")
            self.assertEqual(ver_obj["database"]["clusters"][0]["ready_instances"], 3)
            self.assertTrue(ver_obj["cluster_ha"]["traefik"]["ha_ready"])
            self.assertTrue(ver_obj["cluster_ha"]["coredns"]["ha_ready"])
            check_names = {c["name"] for c in ver_obj["checks"]}
            self.assertIn("cnpg_cluster:app-base-pg", check_names)
            self.assertFalse(any("app-base-pg-" in n or "postgres-0" in n for n in check_names))
            self.assertTrue(any(h.startswith("bi-resolve-test.example.internal") for h in srv.seen_hosts))
            self.assertTrue(any(h.startswith("status-resolve-test.example.internal") for h in srv.seen_hosts))

            # Also verify CBI_INGRESS_RESOLVE_IP env var works on both status and verify
            st_env_ip = self._run_cli(
                ["--env", "prod", "status", "--json"],
                home=home,
                extra_env={"CBICTL_KUBECTL_BIN": str(stub_kubectl), "CBI_INGRESS_RESOLVE_IP": "127.0.0.1"},
            )
            self.assertEqual(st_env_ip.returncode, 0, st_env_ip.stderr)
            st_env_obj = json.loads(st_env_ip.stdout)
            self.assertTrue(st_env_obj["healthy"])
            self.assertEqual(st_env_obj["resolve_ip"], "127.0.0.1")
            self.assertTrue(st_env_obj["observability"]["statuspage"]["reachable"])
            self.assertEqual(st_env_obj["database"]["clusters"][0]["current_primary"], "app-base-pg-2")
            self.assertEqual(st_env_obj["cluster_ha"]["traefik"]["ready"], 3)
            self.assertEqual(st_env_obj["cluster_ha"]["coredns"]["ready"], 3)

            # Human-readable status output renders CNPG Database & Cluster HA sections cleanly
            st_human = self._run_cli(
                ["--env", "prod", "status", "--resolve-ip", "127.0.0.1"],
                home=home,
                extra_env={"CBICTL_KUBECTL_BIN": str(stub_kubectl)},
            )
            self.assertEqual(st_human.returncode, 0, st_human.stderr)
            self.assertIn("CNPG Database:", st_human.stdout)
            self.assertIn("app-base-pg-2", st_human.stdout)
            self.assertIn("Cluster HA (kube-system):", st_human.stdout)

            # 4) Degraded CNPG cluster fails verify (exit 1) and marks status unhealthy
            td_deg = td / "cnpg_degraded"
            td_deg.mkdir()
            degraded_kubectl, _ = _make_stub_kubectl(
                td_deg,
                pod_image_api=f"{reg_host}/app-base/api:prod-abc",
                pod_digest_api=SAMPLE_DIGEST_API,
                pod_image_web=f"{reg_host}/app-base/web:prod-abc",
                pod_digest_web=SAMPLE_DIGEST_WEB,
                include_cnpg_pods=True,
                cnpg_clusters=[
                    {
                        "metadata": {"name": "app-base-pg", "namespace": "bi-prod"},
                        "spec": {"instances": 3},
                        "status": {
                            "instances": 3,
                            "readyInstances": 1,
                            "currentPrimary": "app-base-pg-2",
                            "phase": "Not enough instances",
                        },
                    }
                ],
                kube_system_ha={"traefik": [1, 1], "coredns": [1, 1]},
            )
            ver_deg = self._run_cli(
                ["--env", "prod", "verify", "--build-manifest", str(bm), "--resolve-ip", "127.0.0.1", "--json"],
                home=home,
                extra_env={"CBICTL_KUBECTL_BIN": str(degraded_kubectl)},
            )
            self.assertEqual(ver_deg.returncode, 1)
            deg_obj = json.loads(ver_deg.stdout)
            cnpg_chk = next(c for c in deg_obj["checks"] if c["name"] == "cnpg_cluster:app-base-pg")
            self.assertFalse(cnpg_chk["ok"])
            self.assertFalse(deg_obj["cluster_ha"]["traefik"]["ha_ready"])
            st_deg = self._run_cli(
                ["--env", "prod", "status", "--resolve-ip", "127.0.0.1", "--json"],
                home=home,
                extra_env={"CBICTL_KUBECTL_BIN": str(degraded_kubectl)},
            )
            self.assertFalse(json.loads(st_deg.stdout)["healthy"])

            # 5) _collect_live_image_digests excludes CNPG and legacy Postgres pods
            sys.path.insert(0, str(REPO_ROOT / "scripts" / "cbictl-lib"))
            from k8s import _collect_live_image_digests

            os.environ["CBICTL_KUBECTL_BIN"] = str(stub_kubectl)
            try:
                live_imgs = _collect_live_image_digests(
                    {"kubeconfig": str(kc), "context": "k3s-app-base", "namespace": "bi-prod"},
                    "bi-prod",
                )
            finally:
                os.environ.pop("CBICTL_KUBECTL_BIN", None)
            self.assertEqual({i["component"] for i in live_imgs}, {"api", "web"})

            # 6) Graceful skip when CNPG CRD is absent (e.g. preview without CNPG)
            td_no_crd = td / "no_cnpg_crd"
            td_no_crd.mkdir()
            no_crd_kubectl, _ = _make_stub_kubectl(
                td_no_crd,
                pod_image_api=f"{reg_host}/app-base/api:prod-abc",
                pod_digest_api=SAMPLE_DIGEST_API,
                pod_image_web=f"{reg_host}/app-base/web:prod-abc",
                pod_digest_web=SAMPLE_DIGEST_WEB,
                include_postgres_pod=True,
                cnpg_clusters=None,
            )
            ver_no_crd = self._run_cli(
                ["--env", "prod", "verify", "--build-manifest", str(bm), "--resolve-ip", "127.0.0.1", "--json"],
                home=home,
                extra_env={"CBICTL_KUBECTL_BIN": str(no_crd_kubectl)},
            )
            self.assertEqual(ver_no_crd.returncode, 0, ver_no_crd.stdout + ver_no_crd.stderr)
            no_crd_obj = json.loads(ver_no_crd.stdout)
            self.assertFalse(no_crd_obj["database"]["crd_present"])
            self.assertEqual(no_crd_obj["database"]["clusters"], [])
            self.assertEqual(no_crd_obj["excluded_db_pod_count"], 1)

    def test_16_carbon_cr_round1_https_sni_redirects_cnpg_coexistence_and_guards(self) -> None:
        sys.path.insert(0, str(REPO_ROOT / "scripts" / "cbictl-lib"))
        from k8s import open_http_request

        with tempfile.TemporaryDirectory() as raw_td:
            td = Path(raw_td)
            home = td / "cbictl-home"
            kc = td / "kubeconfig.yaml"
            kc.write_text("apiVersion: v1\nkind: Config\n", encoding="utf-8")

            # 1) CBI_INGRESS_RESOLVE_IP validation in profile.py & pre-mutation execute_rollout_action
            for bad_ip in ("app.example.internal", "0.0.0.0", "::", "255.255.255.255", "224.0.0.1"):
                bad_env_file = self._write_env_file(td, extra_lines=[f"CBI_INGRESS_RESOLVE_IP={bad_ip}"])
                res_bad = self._run_cli(["env", "create", "--env", "preview", "--file", str(bad_env_file), "--json"], home=home)
                self.assertEqual(res_bad.returncode, 2, f"env create must reject CBI_INGRESS_RESOLVE_IP={bad_ip}")

            # Pre-mutation guard in deploy --dry-run if ambient CBI_INGRESS_RESOLVE_IP is malformed
            valid_env_file = self._write_env_file(td)
            self.assertEqual(self._run_cli(["env", "create", "--env", "preview", "--file", str(valid_env_file)], home=home).returncode, 0)
            dep_bad_ip = self._run_cli(
                ["--env", "preview", "deploy", "--dry-run", "--json"],
                home=home,
                extra_env={"CBI_INGRESS_RESOLVE_IP": "0.0.0.0"},
            )
            self.assertEqual(dep_bad_ip.returncode, 2)

            # 2) --ca-file fails closed in status even when CBI_STATUSPAGE_URL is unset
            no_sp_env = td / "no-sp.env.k8s"
            no_sp_env.write_text(
                "\n".join(
                    [
                        f"CBI_KUBECONFIG={kc}",
                        "CBI_CONTEXT=k3s-app-base",
                        "CBI_NAMESPACE=bi-preview",
                        "CBI_REGISTRY=registry.example.internal",
                        "CBI_REPLICAS=2",
                    ]
                )
                + "\n",
                encoding="utf-8",
            )
            home_nosp = td / "home-nosp"
            self.assertEqual(self._run_cli(["env", "create", "--env", "preview", "--file", str(no_sp_env)], home=home_nosp).returncode, 0)
            stub_nosp, _ = _make_stub_kubectl(td / "nosp_k" if (td / "nosp_k").mkdir() or True else td)
            bad_ca_st = self._run_cli(
                ["--env", "preview", "status", "--ca-file", str(td / "missing-ca.crt"), "--json"],
                home=home_nosp,
                extra_env={"CBICTL_KUBECTL_BIN": str(stub_nosp)},
            )
            self.assertEqual(bad_ca_st.returncode, 2)

            # 3) Explicit --pg-pod on CNPG infers `-c postgres`, rejects replica, honors --pg-container,
            #    and CNPG+legacy coexistence fails closed when target CNPG cluster has only replicas!
            prod_home = td / "prod-home"
            prod_env = td / "prod-coexist.env.k8s"
            prod_env.write_text(
                "\n".join(
                    [
                        f"CBI_KUBECONFIG={kc}",
                        "CBI_CONTEXT=k3s-app-base",
                        "CBI_NAMESPACE=bi-prod",
                        "CBI_REGISTRY=registry.example.internal",
                        "CBI_REPLICAS=3",
                        "CONTROL_PLANE_ADMIN_PG_URL=postgres://bi_migrator:secret123@app-base-pg-rw.bi-prod.svc.cluster.local:5432/app_base",
                    ]
                )
                + "\n",
                encoding="utf-8",
            )
            self.assertEqual(self._run_cli(["env", "create", "--env", "prod", "--file", str(prod_env)], home=prod_home).returncode, 0)

            coexist_ok_dir = td / "coexist_ok"
            coexist_ok_dir.mkdir()
            coexist_ok_kubectl, coexist_ok_log = _make_stub_kubectl(
                coexist_ok_dir,
                include_postgres_pod=True,
                include_cnpg_pods=True,
                include_cnpg_pooler=True,
            )
            # Explicit --pg-pod app-base-pg-2 infers `-c postgres`!
            exp_ok = self._run_cli(
                ["--env", "prod", "db", "status", "--pg-pod", "app-base-pg-2", "--json"],
                home=prod_home,
                extra_env={"CBICTL_KUBECTL_BIN": str(coexist_ok_kubectl)},
            )
            self.assertEqual(exp_ok.returncode, 0, exp_ok.stderr)
            self.assertEqual(json.loads(exp_ok.stdout)["pg_container"], "postgres")
            exp_calls = [json.loads(l) for l in coexist_ok_log.read_text(encoding="utf-8").splitlines()]
            exp_exec = next(c for c in exp_calls if "exec" in c["argv"])
            self.assertEqual(exp_exec["argv"][exp_exec["argv"].index("-c") + 1], "postgres")

            # Explicit --pg-pod pointing to CNPG replica app-base-pg-1 is rejected fail-closed (exit 2)
            exp_rep = self._run_cli(
                ["--env", "prod", "db", "status", "--pg-pod", "app-base-pg-1", "--json"],
                home=prod_home,
                extra_env={"CBICTL_KUBECTL_BIN": str(coexist_ok_kubectl)},
            )
            self.assertEqual(exp_rep.returncode, 2)

            # Explicit --pg-container custom-pg overrides container name
            coexist_ok_log.unlink(missing_ok=True)
            exp_c = self._run_cli(
                ["--env", "prod", "db", "status", "--pg-pod", "app-base-pg-2", "--pg-container", "custom-pg", "--json"],
                home=prod_home,
                extra_env={"CBICTL_KUBECTL_BIN": str(coexist_ok_kubectl)},
            )
            self.assertEqual(exp_c.returncode, 0, exp_c.stderr)
            self.assertEqual(json.loads(exp_c.stdout)["pg_container"], "custom-pg")

            # CNPG+legacy failover coexistence: CNPG has only replicas while legacy app-base-postgres-0 is Running -> MUST FAIL CLOSED!
            coexist_fail_dir = td / "coexist_fail"
            coexist_fail_dir.mkdir()
            coexist_fail_kubectl, _ = _make_stub_kubectl(
                coexist_fail_dir,
                include_postgres_pod=True,
                include_cnpg_pods=True,
                cnpg_only_replicas=True,
            )
            st_coexist_fail = self._run_cli(
                ["--env", "prod", "db", "status", "--json"],
                home=prod_home,
                extra_env={"CBICTL_KUBECTL_BIN": str(coexist_fail_kubectl)},
            )
            self.assertEqual(st_coexist_fail.returncode, 1)
            self.assertIn("app-base-pg", st_coexist_fail.stderr)

            # 4) RBAC Forbidden & "unhealthy" word-boundary phase & Pooler pod exclusion
            with _MockOpsHttpServer() as srv:
                reg_host = f"127.0.0.1:{srv.port}"
                bm = td / "b.json"
                bm.write_text(
                    json.dumps(
                        {
                            "components": [
                                {"component": "api", "digest": SAMPLE_DIGEST_API},
                                {"component": "web", "digest": SAMPLE_DIGEST_WEB},
                            ]
                        }
                    ),
                    encoding="utf-8",
                )
                rb_env = self._write_env_file(td, namespace="bi-prod", replicas=3, base_url=srv.base_url, registry=reg_host)
                rb_home = td / "rb-home"
                self.assertEqual(self._run_cli(["env", "create", "--env", "prod", "--file", str(rb_env)], home=rb_home).returncode, 0)

                # (a) RBAC Forbidden WITH active CNPG pods -> fails verify & marks status unhealthy!
                forb_cnpg_dir = td / "forb_cnpg"
                forb_cnpg_dir.mkdir()
                forb_cnpg_kubectl, _ = _make_stub_kubectl(
                    forb_cnpg_dir,
                    pod_image_api=f"{reg_host}/app-base/api:prod-abc",
                    pod_image_web=f"{reg_host}/app-base/web:prod-abc",
                    include_cnpg_pods=True,
                    include_cnpg_pooler=True,
                    cnpg_forbidden=True,
                    kube_system_forbidden=True,
                )
                ver_forb = self._run_cli(
                    ["--env", "prod", "verify", "--build-manifest", str(bm), "--json"],
                    home=rb_home,
                    extra_env={"CBICTL_KUBECTL_BIN": str(forb_cnpg_kubectl)},
                )
                self.assertEqual(ver_forb.returncode, 1)
                ver_forb_obj = json.loads(ver_forb.stdout)
                self.assertIsNone(ver_forb_obj["database"]["crd_present"])
                self.assertEqual(ver_forb_obj["excluded_db_pod_count"], 4)  # 3 CNPG + 1 Pooler
                self.assertTrue(any(c["name"] == "cnpg_cluster_inspection" and not c["ok"] for c in ver_forb_obj["checks"]))
                self.assertFalse(ver_forb_obj["cluster_ha"]["traefik"]["present"])

                st_forb = self._run_cli(
                    ["--env", "prod", "status", "--json"],
                    home=rb_home,
                    extra_env={"CBICTL_KUBECTL_BIN": str(forb_cnpg_kubectl)},
                )
                self.assertFalse(json.loads(st_forb.stdout)["healthy"])

                # (b) RBAC Forbidden WITHOUT CNPG pods -> gracefully skips!
                forb_nocnpg_dir = td / "forb_nocnpg"
                forb_nocnpg_dir.mkdir()
                forb_nocnpg_kubectl, _ = _make_stub_kubectl(
                    forb_nocnpg_dir,
                    pod_image_api=f"{reg_host}/app-base/api:prod-abc",
                    pod_image_web=f"{reg_host}/app-base/web:prod-abc",
                    include_cnpg_pods=False,
                    cnpg_forbidden=True,
                    kube_system_forbidden=True,
                )
                ver_forb_skip = self._run_cli(
                    ["--env", "prod", "verify", "--build-manifest", str(bm), "--json"],
                    home=rb_home,
                    extra_env={"CBICTL_KUBECTL_BIN": str(forb_nocnpg_kubectl)},
                )
                self.assertEqual(ver_forb_skip.returncode, 0, ver_forb_skip.stdout + ver_forb_skip.stderr)

                # (c) Phase "Cluster in unhealthy state" must NOT match "healthy" substring!
                unhealthy_dir = td / "unhealthy_phase"
                unhealthy_dir.mkdir()
                unhealthy_kubectl, _ = _make_stub_kubectl(
                    unhealthy_dir,
                    pod_image_api=f"{reg_host}/app-base/api:prod-abc",
                    pod_image_web=f"{reg_host}/app-base/web:prod-abc",
                    include_cnpg_pods=True,
                    cnpg_clusters=[
                        {
                            "metadata": {"name": "app-base-pg", "namespace": "bi-prod"},
                            "spec": {"instances": 3},
                            "status": {
                                "instances": 3,
                                "readyInstances": 3,
                                "currentPrimary": "app-base-pg-2",
                                "phase": "Cluster in unhealthy state",
                            },
                        }
                    ],
                )
                ver_unh = self._run_cli(
                    ["--env", "prod", "verify", "--build-manifest", str(bm), "--json"],
                    home=rb_home,
                    extra_env={"CBICTL_KUBECTL_BIN": str(unhealthy_kubectl)},
                )
                self.assertEqual(ver_unh.returncode, 1)
                self.assertFalse(
                    next(c for c in json.loads(ver_unh.stdout)["checks"] if c["name"] == "cnpg_cluster:app-base-pg")["ok"]
                )

            # 5) Hermetic HTTPS --resolve-ip + TLS SNI + --ca-file + redirect isolation & no-downgrade tests
            if shutil.which("openssl"):
                cert_pem = td / "tls-cert.pem"
                key_pem = td / "tls-key.pem"
                subprocess.run(
                    [
                        "openssl",
                        "req",
                        "-x509",
                        "-newkey",
                        "rsa:2048",
                        "-nodes",
                        "-days",
                        "1",
                        "-keyout",
                        str(key_pem),
                        "-out",
                        str(cert_pem),
                        "-subj",
                        "/CN=bi-resolve-test.example.internal",
                        "-addext",
                        "subjectAltName=DNS:bi-resolve-test.example.internal",
                    ],
                    capture_output=True,
                    check=True,
                    timeout=15,
                )

                seen_sni: list[str] = []
                seen_tls_hosts: list[str] = []
                seen_other_hits: list[str] = []

                class OtherHandler(BaseHTTPRequestHandler):
                    def log_message(self, fmt: str, *args: Any) -> None:
                        return

                    def do_GET(self) -> None:
                        seen_other_hits.append(self.path)
                        body = json.dumps({"ok": True, "source": "other"}).encode("utf-8")
                        self.send_response(200)
                        self.send_header("Content-Type", "application/json")
                        self.send_header("Content-Length", str(len(body)))
                        self.end_headers()
                        self.wfile.write(body)

                other_srv = ThreadingHTTPServer(("127.0.0.1", 0), OtherHandler)
                other_port = other_srv.server_address[1]
                other_thread = threading.Thread(target=other_srv.serve_forever, daemon=True)
                other_thread.start()

                https_port_holder: dict[str, int] = {"https": 0, "http": 0}

                class TlsHandler(BaseHTTPRequestHandler):
                    def log_message(self, fmt: str, *args: Any) -> None:
                        return

                    def do_GET(self) -> None:
                        seen_tls_hosts.append(self.headers.get("Host", ""))
                        if self.path == "/downgrade-http":
                            self.send_response(302)
                            self.send_header("Location", f"http://bi-resolve-test.example.internal:{https_port_holder['http']}/api/health")
                            self.end_headers()
                            return
                        if self.path in ("/api/health", "/healthz", "/readyz"):
                            body = json.dumps({"ok": True, "status": "ok"}).encode("utf-8")
                            ctype = "application/json"
                        elif self.path == "/api/status":
                            body = json.dumps({"ok": True, "overallStatus": "healthy"}).encode("utf-8")
                            ctype = "application/json"
                        else:
                            body = b"<!doctype html><html><body>ok</body></html>"
                            ctype = "text/html"
                        self.send_response(200)
                        self.send_header("Content-Type", ctype)
                        self.send_header("Content-Length", str(len(body)))
                        self.end_headers()
                        self.wfile.write(body)

                https_srv = ThreadingHTTPServer(("127.0.0.1", 0), TlsHandler)
                https_port_holder["https"] = https_srv.server_address[1]
                srv_ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
                srv_ctx.load_cert_chain(certfile=str(cert_pem), keyfile=str(key_pem))

                def _sni_cb(_sock: Any, server_name: str, _ctx: Any) -> None:
                    if server_name:
                        seen_sni.append(server_name)

                srv_ctx.sni_callback = _sni_cb
                https_srv.socket = srv_ctx.wrap_socket(https_srv.socket, server_side=True)
                https_thread = threading.Thread(target=https_srv.serve_forever, daemon=True)
                https_thread.start()

                class HttpRedirector(BaseHTTPRequestHandler):
                    def log_message(self, fmt: str, *args: Any) -> None:
                        return

                    def do_GET(self) -> None:
                        if self.path == "/same-host-https":
                            self.send_response(308)
                            self.send_header(
                                "Location",
                                f"https://bi-resolve-test.example.internal:{https_port_holder['https']}/api/health",
                            )
                            self.end_headers()
                            return
                        if self.path == "/cross-host-ip":
                            self.send_response(302)
                            self.send_header("Location", f"http://127.0.0.1:{other_port}/target")
                            self.end_headers()
                            return
                        if self.path == "/cross-host-dns":
                            self.send_response(302)
                            self.send_header(
                                "Location",
                                f"http://other-host.invalid:{https_port_holder['http']}/should-not-hit-resolve-ip",
                            )
                            self.end_headers()
                            return
                        self.send_response(200)
                        self.end_headers()

                http_srv = ThreadingHTTPServer(("127.0.0.1", 0), HttpRedirector)
                https_port_holder["http"] = http_srv.server_address[1]
                http_thread = threading.Thread(target=http_srv.serve_forever, daemon=True)
                http_thread.start()

                try:
                    import urllib.error as _urlerr
                    import urllib.request as _urlreq

                    # (a) Direct HTTPS with --resolve-ip + --ca-file preserves SNI & Host
                    with open_http_request(
                        _urlreq.Request(f"https://bi-resolve-test.example.internal:{https_port_holder['https']}/api/health"),
                        resolve_ip="127.0.0.1",
                        ca_file=str(cert_pem),
                    ) as resp:
                        self.assertEqual(resp.status, 200)
                    self.assertIn("bi-resolve-test.example.internal", seen_sni)
                    self.assertTrue(any(h.startswith("bi-resolve-test.example.internal") for h in seen_tls_hosts))

                    # (b) Hostname mismatch fails TLS verification!
                    with self.assertRaises((_urlerr.URLError, ssl.SSLError)):
                        open_http_request(
                            _urlreq.Request(f"https://wrong-host.example.internal:{https_port_holder['https']}/api/health"),
                            resolve_ip="127.0.0.1",
                            ca_file=str(cert_pem),
                        )

                    # (c) Same-host 308 HTTP -> HTTPS redirect stays on resolve_ip & verifies TLS SNI!
                    with open_http_request(
                        _urlreq.Request(f"http://bi-resolve-test.example.internal:{https_port_holder['http']}/same-host-https"),
                        resolve_ip="127.0.0.1",
                        ca_file=str(cert_pem),
                    ) as resp:
                        self.assertEqual(resp.status, 200)

                    # (d) Cross-host IP-literal redirect goes directly to redirect target,
                    #     and cross-host DNS redirect is NOT hijacked onto resolve_ip!
                    with open_http_request(
                        _urlreq.Request(f"http://bi-resolve-test.example.internal:{https_port_holder['http']}/cross-host-ip"),
                        resolve_ip="127.0.0.1",
                        ca_file=str(cert_pem),
                    ) as resp:
                        self.assertEqual(resp.status, 200)
                    self.assertIn("/target", seen_other_hits)

                    with self.assertRaises(_urlerr.URLError):
                        open_http_request(
                            _urlreq.Request(f"http://bi-resolve-test.example.internal:{https_port_holder['http']}/cross-host-dns"),
                            resolve_ip="127.0.0.1",
                            ca_file=str(cert_pem),
                        )

                    # (e) HTTPS -> HTTP downgrade redirect is refused fail-closed!
                    with self.assertRaises(_urlerr.URLError) as ctx_down:
                        open_http_request(
                            _urlreq.Request(f"https://bi-resolve-test.example.internal:{https_port_holder['https']}/downgrade-http"),
                            resolve_ip="127.0.0.1",
                            ca_file=str(cert_pem),
                        )
                    self.assertIn("HTTPS", str(ctx_down.exception))
                finally:
                    https_srv.shutdown()
                    https_srv.server_close()
                    http_srv.shutdown()
                    http_srv.server_close()
                    other_srv.shutdown()
                    other_srv.server_close()
                    https_thread.join(timeout=5)
                    http_thread.join(timeout=5)
                    other_thread.join(timeout=5)

    def test_17_cbictl_verify_containerd_image_id_statuspage_nodeport_and_completed_pods(self) -> None:
        with _MockOpsHttpServer() as srv, tempfile.TemporaryDirectory() as raw_td:
            td = Path(raw_td)
            home = td / "cbictl-home"
            reg_host = "registry.example.internal"
            stub_kubectl, _ = _make_stub_kubectl(
                td,
                pod_image_api="sha256:" + "a" * 64,
                pod_image_id_api=f"{reg_host}/app-base/api@{SAMPLE_DIGEST_API}",
                pod_digest_api=SAMPLE_DIGEST_API,
                pod_image_web="sha256:" + "b" * 64,
                pod_image_id_web=f"{reg_host}/app-base/web@{SAMPLE_DIGEST_WEB}",
                pod_digest_web=SAMPLE_DIGEST_WEB,
                traefik_nodeport=srv.port,
            )
            with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as probe_sock:
                probe_sock.bind(("127.0.0.1", 0))
                closed_port = probe_sock.getsockname()[1]
            env_file = self._write_env_file(
                td,
                base_url=srv.base_url,
                registry=reg_host,
                statuspage_url=f"http://127.0.0.1:{closed_port}",
            )
            self.assertEqual(
                self._run_cli(["env", "create", "--env", "preview", "--file", str(env_file)], home=home).returncode,
                0,
            )
            bm = td / "build.json"
            bm.write_text(
                json.dumps(
                    {
                        "components": [
                            {"component": "api", "digest": SAMPLE_DIGEST_API},
                            {"component": "web", "digest": SAMPLE_DIGEST_WEB},
                        ]
                    }
                ),
                encoding="utf-8",
            )
            ver = self._run_cli(
                ["--env", "preview", "verify", "--build-manifest", str(bm), "--json"],
                home=home,
                extra_env={"CBICTL_KUBECTL_BIN": str(stub_kubectl)},
            )
            self.assertEqual(ver.returncode, 0, ver.stdout + ver.stderr)
            ver_obj = json.loads(ver.stdout)
            self.assertTrue(ver_obj["ok"], ver_obj)
            self.assertTrue(all(c["ok"] for c in ver_obj["checks"]), ver_obj["checks"])

            st = self._run_cli(
                ["--env", "preview", "status", "--json"],
                home=home,
                extra_env={"CBICTL_KUBECTL_BIN": str(stub_kubectl)},
            )
            self.assertEqual(st.returncode, 0, st.stderr)
            st_obj = json.loads(st.stdout)
            sp = st_obj["observability"]["statuspage"]
            self.assertTrue(sp["reachable"])
            self.assertEqual(sp["via"], f"http://127.0.0.1:{srv.port}")
            self.assertIn(f"127.0.0.1:{closed_port}", srv.seen_hosts)

            td_done = td / "completed-pod"
            td_done.mkdir()
            completed_kubectl, _ = _make_stub_kubectl(
                td_done,
                extra_pods=[
                    {
                        "metadata": {
                            "name": "old-etl-job",
                            "labels": {"app.kubernetes.io/component": "pipeline"},
                        },
                        "status": {
                            "phase": "Succeeded",
                            "containerStatuses": [
                                {
                                    "name": "pipeline",
                                    "image": f"{reg_host}/app-base/pipeline@sha256:" + "e" * 64,
                                    "imageID": f"{reg_host}/app-base/pipeline@sha256:" + "e" * 64,
                                }
                            ],
                        },
                    }
                ],
            )
            sys.path.insert(0, str(REPO_ROOT / "scripts" / "cbictl-lib"))
            from k8s import _collect_live_image_digests

            os.environ["CBICTL_KUBECTL_BIN"] = str(completed_kubectl)
            try:
                live = _collect_live_image_digests(
                    {"kubeconfig": str(td_done / "kubeconfig.yaml"), "context": "k3s-app-base", "namespace": "bi-preview"},
                    "bi-preview",
                )
            finally:
                os.environ.pop("CBICTL_KUBECTL_BIN", None)
            self.assertEqual({item["component"] for item in live}, {"api", "web"})

    def test_18_gitlab_ci_cross_platform_and_no_local_paths(self) -> None:
        self.assertTrue(GITLAB_CI.is_file(), ".gitlab-ci.yml template must exist")
        raw = GITLAB_CI.read_text(encoding="utf-8")
        docs = _load_yaml_docs(raw)
        self.assertEqual(len(docs), 1)
        ci = docs[0]
        self.assertNotIn("tags", ci.get("default", {}), "default must not assign privileged deploy tags to MR jobs")
        self.assertIn("lint-and-test", ci)
        self.assertEqual(ci["lint-and-test"].get("extends"), ".ci_runner")
        ci_tags = set(ci.get(".ci_runner", {}).get("tags", []))
        self.assertNotIn("local-deploy", ci_tags)
        self.assertNotIn("k8s", ci_tags)
        deploy_tags = set(ci.get(".deploy_runner", {}).get("tags", []))
        self.assertIn("local-deploy", deploy_tags)
        self.assertNotIn("/tmp/", ci["variables"]["CBICTL_HOME"], "CBICTL_HOME must not use shared /tmp/")
        sys.path.insert(0, str(REPO_ROOT / "scripts" / "cbictl-lib"))
        from profile import resolve_home

        expanded_ci_home = (
            str(ci["variables"]["CBICTL_HOME"])
            .replace("${CI_PROJECT_DIR}", str(REPO_ROOT))
            .replace("${CI_JOB_ID}", "99999")
        )
        resolved_ci_home = resolve_home(Path(expanded_ci_home), repo_root=REPO_ROOT)
        self.assertNotIn(REPO_ROOT.resolve(), resolved_ci_home.parents)
        self.assertNotEqual(REPO_ROOT.resolve(), resolved_ci_home)
        lint_env = ci["lint-and-test"]["variables"]
        self.assertEqual(lint_env["KUBECONFIG"], "/dev/null")
        self.assertEqual(lint_env["CONTROL_PLANE_DRIVER"], "memory")
        self.assertEqual(lint_env["COOKIE_SECURE"], "false")
        self.assertEqual(lint_env["CERBOS_MODE"], "v3")
        self.assertEqual(lint_env["REPORT_SCHEDULER_ENABLED"], "false")
        self.assertEqual(lint_env["NO_PROXY"], "127.0.0.1,localhost")
        self.assertNotIn("/Users/", raw, ".gitlab-ci.yml must not hardcode macOS /Users/ paths")
        self.assertNotIn("/home/", raw, ".gitlab-ci.yml must not hardcode Linux /home/ paths")
        self.assertIn("${CBI_PG_BACKUP_DIR:-${HOME}/.app-base/db-backups}", raw)
        self.assertIn("./scripts/cbictl", raw)
        self.assertIn("--build-manifest", raw)

    def test_19_preview_dcdn_sea_mea_hmt_safe_defaults_and_prod_isolation(self) -> None:
        if not shutil.which("kubectl"):
            self.skipTest("kubectl not installed")
        preview_cm_rendered = subprocess.check_output(
            ["kubectl", "kustomize", str(K8S_ROOT / "overlays" / "preview")],
            text=True,
            env={**os.environ, "KUBECONFIG": "/dev/null"},
            timeout=30,
        )
        preview_docs = _load_yaml_docs(preview_cm_rendered)
        preview_cm = next(
            d for d in preview_docs
            if d.get("kind") == "ConfigMap" and d.get("metadata", {}).get("name") == "app-base-config"
        )
        preview_data = preview_cm["data"]
        self.assertEqual(preview_data["DCDN_EDGE_CACHE_ENABLED"], "false")
        self.assertEqual(preview_data["DCDN_SLICE_PATH_STYLE"], "version_prefix")
        self.assertEqual(preview_data["DCDN_ENFORCE_ACTIVE_VERSION"], "true")
        self.assertEqual(preview_data["DCDN_TARGET_REGIONS"], "SEA,MEA,HMT")

        prod_cm_text = (K8S_ROOT / "overlays" / "prod" / "configmap-patch.yaml").read_text(encoding="utf-8")
        self.assertNotIn("DCDN_EDGE_CACHE_ENABLED", prod_cm_text)
        self.assertNotIn("DCDN_TARGET_REGIONS", prod_cm_text)

    def test_20_docker_build_speed_dockerignore_layering_and_parallel_build(self) -> None:
        """Verify .dockerignore, Dockerfile dependency layering/BuildKit cache mounts,
        zero recursive chown, GitLab CI BuildKit settings, and cbictl parallel build contracts."""
        # 1) .dockerignore exclusions & preserved build roots
        dockerignore_path = REPO_ROOT / ".dockerignore"
        self.assertTrue(dockerignore_path.is_file(), ".dockerignore must exist at repo root")
        ignore_lines = [
            line.strip()
            for line in dockerignore_path.read_text(encoding="utf-8").splitlines()
            if line.strip() and not line.strip().startswith("#")
        ]
        ignore_set = set(ignore_lines)
        for required_excl in (
            ".git",
            "**/node_modules",
            ".turbo",
            "apps/*/dist",
            "api/_lakehouse",
            "sandbox/feishu-bitable/data",
            ".factory-state",
            ".factory",
            ".agents",
            ".ci-receipts",
            ".env",
            ".env.*",
            "*.env.k8s",
            ".ci-cbictl-home-*",
            "docs",
            "**/*.md",
            "deploy/k8s",
        ):
            self.assertIn(required_excl, ignore_set, f".dockerignore missing required exclusion: {required_excl}")
        for preserved in (
            "package.json",
            "pnpm-lock.yaml",
            "pnpm-workspace.yaml",
            "tsconfig.base.json",
            "packages",
            "packages/",
            "domains",
            "domains/",
            "apps",
            "apps/",
            "apps/api",
            "apps/web",
            "apps/status-page",
            "services",
            "services/",
            "db",
            "db/",
            "policies",
            "policies/",
            "deploy",
            "deploy/",
            "deploy/docker",
            "deploy/docker/",
        ):
            self.assertNotIn(preserved, ignore_set, f".dockerignore must NOT exclude required build path: {preserved}")

        # 2) All 4 Dockerfiles: manifests-only COPY before pnpm install, BuildKit pnpm cache mount,
        #    source COPY after pnpm install, zero recursive chown, and GIT_SHA LABEL after heavy layers
        manifest_allowed = {"package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml"}
        for name in ("Dockerfile.api", "Dockerfile.web", "Dockerfile.pipeline", "Dockerfile.status-page"):
            text = (DOCKER_ROOT / name).read_text(encoding="utf-8")
            self.assertNotRegex(
                text,
                r"\bchown\s+(?:-[A-Za-z]*[Rr]|--recursive)\b",
                f"{name} must not perform slow recursive chown",
            )
            lines = [ln.strip() for ln in text.splitlines()]
            pre_install_sources: list[str] = []
            post_install_copy_seen = False
            install_line: str | None = None
            install_idx = -1
            for idx, line in enumerate(lines):
                if re.match(r"^FROM\s+", line, re.I):
                    if install_idx == -1:
                        pre_install_sources.clear()
                    continue
                if install_idx == -1 and re.match(r"^RUN\b.*pnpm\s+install\b.*--frozen-lockfile", line):
                    install_line = line
                    install_idx = idx
                    continue
                if re.match(r"^COPY\s+", line, re.I):
                    toks = [t for t in re.sub(r"^COPY\s+", "", line, flags=re.I).split() if not t.startswith("--")]
                    if len(toks) >= 2:
                        if install_idx == -1:
                            for src in toks[:-1]:
                                pre_install_sources.append(src.lstrip("./").rstrip("/"))
                        else:
                            post_install_copy_seen = True

            self.assertIsNotNone(install_line, f"{name} missing RUN pnpm install --frozen-lockfile")
            assert install_line is not None
            self.assertIn(
                "--mount=type=cache",
                install_line,
                f"{name} pnpm install must use BuildKit --mount=type=cache",
            )
            self.assertIn(
                "target=/root/.local/share/pnpm/store",
                install_line,
                f"{name} pnpm install cache mount must target /root/.local/share/pnpm/store",
            )
            self.assertTrue(pre_install_sources, f"{name} missing manifest COPY before pnpm install")
            for src in pre_install_sources:
                is_manifest = src in manifest_allowed or src.endswith("/package.json")
                self.assertTrue(
                    is_manifest,
                    f"{name} must only COPY manifests before pnpm install, found non-manifest source: {src!r}",
                )
            self.assertTrue(post_install_copy_seen, f"{name} must COPY source trees after pnpm install")

            # Ensure runtime stage places ARG GIT_SHA / revision LABEL after heavy dependency layers
            runtime_idx = next(i for i, ln in enumerate(lines) if re.match(r"^FROM\s+.*\bAS\s+runtime\b", ln, re.I))
            runtime_lines = lines[runtime_idx:]
            git_sha_idx = next(
                (i for i, ln in enumerate(runtime_lines) if ln.startswith("ARG GIT_SHA")),
                -1,
            )
            self.assertGreater(git_sha_idx, 0, f"{name} runtime stage missing ARG GIT_SHA")
            for heavy_marker in ("COPY --from=deps", "COPY --from=org-sync-deps", "apt-get install", "pip install"):
                for i, ln in enumerate(runtime_lines):
                    if heavy_marker in ln:
                        self.assertLess(
                            i,
                            git_sha_idx,
                            f"{name} runtime stage must run {heavy_marker!r} before ARG GIT_SHA to preserve cache",
                        )

        # 3) .gitlab-ci.yml build-images enables BuildKit & parallel jobs while preserving runner isolation
        ci_doc = _load_yaml_docs(GITLAB_CI.read_text(encoding="utf-8"))[0]
        build_job = ci_doc["build-images"]
        self.assertEqual(build_job.get("extends"), ".deploy_runner")
        self.assertEqual(str(build_job["variables"]["DOCKER_BUILDKIT"]), "1")
        self.assertEqual(str(build_job["variables"]["CBI_BUILD_PARALLELISM"]), "4")
        build_script = "\n".join(str(step) for step in build_job["script"])
        self.assertIn("--jobs", build_script)

        # 4) cbictl build --jobs / CBI_BUILD_PARALLELISM validation & dry-run determinism
        with tempfile.TemporaryDirectory() as raw_td:
            td = Path(raw_td)
            home = td / "cbictl-home"
            stub_docker, _ = _make_stub_builder(td)

            # Help text exposes --jobs
            self.assertIn("--jobs", self._run_cli(["help", "build"], home=home).stdout)

            # Dry-run respects --jobs and clamps above component count
            dry_clamped = self._run_cli(
                ["build", "--env", "preview", "--component", "all", "--jobs", "10", "--builder", "docker", "--json"],
                home=home,
                extra_env={"CBICTL_DOCKER_BIN": str(stub_docker)},
            )
            self.assertEqual(dry_clamped.returncode, 0, dry_clamped.stderr)
            dry_obj = json.loads(dry_clamped.stdout)
            self.assertEqual(dry_obj["parallelism"], 4)
            self.assertTrue(dry_obj["buildkit"])
            self.assertEqual([c["component"] for c in dry_obj["components"]], ["api", "web", "pipeline", "status-page"])

            # Env var CBI_BUILD_PARALLELISM works and --jobs overrides it
            dry_env = self._run_cli(
                ["build", "--env", "preview", "--component", "all", "--builder", "docker", "--json"],
                home=home,
                extra_env={"CBICTL_DOCKER_BIN": str(stub_docker), "CBI_BUILD_PARALLELISM": "2"},
            )
            self.assertEqual(dry_env.returncode, 0, dry_env.stderr)
            self.assertEqual(json.loads(dry_env.stdout)["parallelism"], 2)

            dry_override = self._run_cli(
                ["build", "--env", "preview", "--component", "all", "--jobs", "3", "--builder", "docker", "--json"],
                home=home,
                extra_env={"CBICTL_DOCKER_BIN": str(stub_docker), "CBI_BUILD_PARALLELISM": "1"},
            )
            self.assertEqual(dry_override.returncode, 0, dry_override.stderr)
            self.assertEqual(json.loads(dry_override.stdout)["parallelism"], 3)

            # Invalid --jobs or CBI_BUILD_PARALLELISM rejected with exit code 2
            for bad_args, bad_env in (
                (["--jobs", "0"], {}),
                (["--jobs", "-2"], {}),
                ([], {"CBI_BUILD_PARALLELISM": "0"}),
                ([], {"CBI_BUILD_PARALLELISM": "not-a-number"}),
            ):
                bad_res = self._run_cli(
                    ["build", "--env", "preview", "--component", "all", "--builder", "docker", "--dry-run", *bad_args],
                    home=home,
                    extra_env={"CBICTL_DOCKER_BIN": str(stub_docker), **bad_env},
                )
                self.assertEqual(bad_res.returncode, 2, f"Expected exit 2 for args={bad_args} env={bad_env}")

            # 5) Live concurrent 4-image build: proves overlap, DOCKER_BUILDKIT=1 propagation,
            #    and deterministic component ordering even when workers finish in reverse order
            events_log = td / "parallel-events.jsonl"
            active_dir = td / "active-workers"
            active_dir.mkdir()
            manifest_bodies = {
                "api": b'{"schemaVersion":2,"comp":"api"}',
                "web": b'{"schemaVersion":2,"comp":"web"}',
                "pipeline": b'{"schemaVersion":2,"comp":"pipeline"}',
                "status-page": b'{"schemaVersion":2,"comp":"status-page"}',
            }
            digests = {
                comp: f"sha256:{hashlib.sha256(body).hexdigest()}"
                for comp, body in manifest_bodies.items()
            }
            concurrent_stub = _write_executable(
                td / "stub-docker-parallel",
                f"""#!{sys.executable}
import json, os, sys, time
from pathlib import Path

events_log = Path({str(events_log)!r})
active_dir = Path({str(active_dir)!r})
digests = {digests!r}
delays = {{"api": 0.30, "web": 0.22, "pipeline": 0.14, "status-page": 0.06}}
argv = sys.argv[1:]
cmd = argv[0] if argv else ""

def detect_comp(args):
    for a in args:
        for c in ("status-page", "pipeline", "web", "api"):
            if f"/{{c}}:" in a or a.endswith(f"Dockerfile.{{c}}"):
                return c
    return "unknown"

comp = detect_comp(argv)
if cmd == "build":
    marker = active_dir / f"{{comp}}-{{os.getpid()}}"
    marker.write_text("1", encoding="utf-8")
    # Poll briefly so sibling workers also register as in-flight
    max_concurrent = 1
    deadline = time.monotonic() + delays.get(comp, 0.05)
    while time.monotonic() < deadline:
        max_concurrent = max(max_concurrent, len(list(active_dir.iterdir())))
        time.sleep(0.01)
    marker.unlink(missing_ok=True)
    with events_log.open("a", encoding="utf-8") as fh:
        fh.write(json.dumps({{
            "cmd": "build",
            "comp": comp,
            "buildkit": os.environ.get("DOCKER_BUILDKIT"),
            "max_concurrent": max_concurrent,
        }}) + "\\n")
    print(f"built {{comp}}")
    sys.exit(0)

if cmd == "push":
    with events_log.open("a", encoding="utf-8") as fh:
        fh.write(json.dumps({{
            "cmd": "push",
            "comp": comp,
            "buildkit": os.environ.get("DOCKER_BUILDKIT"),
        }}) + "\\n")
    print(f"latest: digest: {{digests[comp]}} size: 1234")
    sys.exit(0)

sys.exit(0)
""",
            )
            manifest_out = td / "parallel-manifest.json"
            with _MockRegistryV2Server() as mock_registry:
                live_par = self._run_cli(
                    [
                        "build", "--env", "preview", "--component", "all", "--jobs", "4",
                        "--builder", "docker", "--registry", f"127.0.0.1:{mock_registry.port}",
                        "--tag", "par-test", "--manifest-out", str(manifest_out),
                        "--yes", "--reason", "parallel build test", "--json",
                    ],
                    home=home,
                    # Deliberately pass DOCKER_BUILDKIT=0 in caller env to prove build_ops enforces "1"
                    extra_env={"CBICTL_DOCKER_BIN": str(concurrent_stub), "DOCKER_BUILDKIT": "0"},
                )
                self.assertEqual(live_par.returncode, 0, live_par.stderr)
                par_obj = json.loads(live_par.stdout)
                self.assertEqual(par_obj["parallelism"], 4)
                self.assertTrue(par_obj["buildkit"])
                self.assertEqual(
                    [c["component"] for c in par_obj["components"]],
                    ["api", "web", "pipeline", "status-page"],
                )
                for item in par_obj["components"]:
                    self.assertEqual(item["digest"], digests[item["component"]])
                written_manifest = json.loads(manifest_out.read_text(encoding="utf-8"))
                self.assertEqual(
                    [c["component"] for c in written_manifest["components"]],
                    ["api", "web", "pipeline", "status-page"],
                )
                events = [json.loads(ln) for ln in events_log.read_text(encoding="utf-8").splitlines() if ln.strip()]
                build_events = [e for e in events if e["cmd"] == "build"]
                self.assertEqual(len(build_events), 4)
                self.assertTrue(
                    all(e["buildkit"] == "1" for e in events),
                    f"DOCKER_BUILDKIT=1 must be propagated to all builder subprocesses: {events}",
                )
                self.assertGreaterEqual(
                    max(e["max_concurrent"] for e in build_events),
                    2,
                    f"Expected concurrent execution across workers, got events: {build_events}",
                )

            # 6) Concurrent error aggregation + secret redaction + zero partial manifest write
            secret_token = "super-secret-registry-token-xyz987"
            fail_home = td / "cbictl-home-fail"
            kc = td / "kc.yaml"
            kc.write_text("apiVersion: v1\nkind: Config\n", encoding="utf-8")
            env_file = td / "preview-secret.env.k8s"
            env_file.write_text(
                "\n".join(
                    [
                        f"CBI_KUBECONFIG={kc}",
                        "CBI_CONTEXT=k3s-app-base",
                        "CBI_NAMESPACE=bi-preview",
                        f"CBI_REGISTRY_TOKEN={secret_token}",
                    ]
                )
                + "\n",
                encoding="utf-8",
            )
            self.assertEqual(
                self._run_cli(["env", "create", "--env", "preview", "--file", str(env_file)], home=fail_home).returncode,
                0,
            )
            failing_stub = _write_executable(
                td / "stub-docker-fail",
                f"""#!{sys.executable}
import sys
argv = sys.argv[1:]
cmd = argv[0] if argv else ""
joined = " ".join(argv)
if cmd == "build" and "Dockerfile.web" in joined:
    print("web compile error leaked=" + {secret_token!r}, file=sys.stderr)
    sys.exit(17)
if cmd == "push" and "/pipeline:" in joined:
    print("pipeline push denied token=" + {secret_token!r}, file=sys.stderr)
    sys.exit(23)
if cmd == "push":
    print("latest: digest: " + {SAMPLE_DIGEST_API!r} + " size: 123")
    sys.exit(0)
sys.exit(0)
""",
            )
            fail_manifest_out = td / "should-not-exist.json"
            with _MockRegistryV2Server() as mock_registry:
                fail_res = self._run_cli(
                    [
                        "build", "--env", "preview", "--component", "all", "--jobs", "4",
                        "--builder", "docker", "--registry", f"127.0.0.1:{mock_registry.port}",
                        "--tag", "fail-test", "--manifest-out", str(fail_manifest_out),
                        "--yes", "--reason", "parallel failure aggregation test", "--json",
                    ],
                    home=fail_home,
                    extra_env={"CBICTL_DOCKER_BIN": str(failing_stub)},
                )
                self.assertEqual(fail_res.returncode, 1)
                self.assertIn("[web]", fail_res.stderr)
                self.assertIn("[pipeline]", fail_res.stderr)
                self.assertNotIn(secret_token, fail_res.stderr)
                self.assertNotIn(secret_token, fail_res.stdout)
                self.assertIn("[REDACTED]", fail_res.stderr)
                self.assertFalse(fail_manifest_out.exists())
                self.assertFalse((fail_home / "builds" / "latest-preview.json").exists())

                # 7) Sequential (--jobs 1) multi-component build also aggregates all errors with secret redaction
                seq_fail_res = self._run_cli(
                    [
                        "build", "--env", "preview", "--component", "all", "--jobs", "1",
                        "--builder", "docker", "--registry", f"127.0.0.1:{mock_registry.port}",
                        "--tag", "seq-fail-test", "--manifest-out", str(fail_manifest_out),
                        "--yes", "--reason", "sequential failure aggregation test", "--json",
                    ],
                    home=fail_home,
                    extra_env={"CBICTL_DOCKER_BIN": str(failing_stub)},
                )
                self.assertEqual(seq_fail_res.returncode, 1)
                self.assertIn("[web]", seq_fail_res.stderr)
                self.assertIn("[pipeline]", seq_fail_res.stderr)
                self.assertNotIn(secret_token, seq_fail_res.stderr)
                self.assertNotIn(secret_token, seq_fail_res.stdout)
                self.assertIn("[REDACTED]", seq_fail_res.stderr)
                self.assertFalse(fail_manifest_out.exists())

            # 8) Subprocess TimeoutExpired is wrapped into redacted OperationalError cleanly
            sys.path.insert(0, str(REPO_ROOT / "scripts" / "cbictl-lib"))
            import build_ops
            from k8s import OperationalError

            orig_run = build_ops.subprocess.run

            def _fake_timeout(*args, **kwargs):
                raise subprocess.TimeoutExpired(
                    cmd=args[0],
                    timeout=1800,
                    output=f"partial leaked={secret_token}",
                    stderr=f"timeout stderr leaked={secret_token}",
                )

            build_ops.subprocess.run = _fake_timeout
            try:
                with self.assertRaises(OperationalError) as ctx:
                    build_ops._build_and_push_component(
                        comp="api",
                        dockerfile_rel="deploy/docker/Dockerfile.api",
                        repo_root=REPO_ROOT,
                        builder_bin="docker",
                        build_cmd=["docker", "build", "."],
                        push_cmds=[["docker", "push", "registry.example.internal/app-base/api:test"]],
                        resolved_registry="registry.example.internal",
                        image_repo="registry.example.internal/app-base/api",
                        primary_tag="test",
                        primary_ref="registry.example.internal/app-base/api:test",
                        sha_ref="registry.example.internal/app-base/api:test",
                        known_secrets=[secret_token],
                        subprocess_env={"DOCKER_BUILDKIT": "1"},
                    )
                self.assertIn("超时", str(ctx.exception))
                self.assertNotIn(secret_token, str(ctx.exception))
                self.assertIn("[REDACTED]", str(ctx.exception))
            finally:
                build_ops.subprocess.run = orig_run


if __name__ == "__main__":
    unittest.main()
