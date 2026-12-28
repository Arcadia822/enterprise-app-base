"""Lightweight stdlib observability helpers for pipeline CLI (metrics + GlitchTip + env logs).

All network calls are strictly fail-open (short timeout, exceptions swallowed) and NEVER
emit or log plaintext DSNs, tokens, or secrets.
"""

from __future__ import annotations

import datetime as dt
import json
import os
import re
import sys
import time
import urllib.parse
import urllib.request
import uuid
from collections.abc import Mapping
from typing import Any

_SAFE_LABEL_RE = re.compile(r"^[a-zA-Z0-9_.-]+$")
_DEFAULT_TIMEOUT_SECONDS = 3.0


def _sanitize_label(raw: str | None, fallback: str = "unknown") -> str:
    if not isinstance(raw, str):
        return fallback
    val = raw.strip()
    if val and _SAFE_LABEL_RE.match(val):
        return val
    return fallback


def resolve_runtime_env(env: Mapping[str, str] | None = None) -> str | None:
    """Resolve explicit runtime env (`APP_ENV` > `BI_ENV` > `SENTRY_ENVIRONMENT`), or None."""
    source = os.environ if env is None else env
    for key in ("APP_ENV", "BI_ENV", "SENTRY_ENVIRONMENT"):
        raw = source.get(key)
        if isinstance(raw, str):
            trimmed = raw.strip()
            if trimmed and _SAFE_LABEL_RE.match(trimmed):
                return trimmed
    return None


def resolve_sentry_environment(env: Mapping[str, str] | None = None) -> str:
    source = os.environ if env is None else env
    explicit = source.get("SENTRY_ENVIRONMENT")
    if isinstance(explicit, str):
        trimmed = explicit.strip()
        if trimmed and _SAFE_LABEL_RE.match(trimmed):
            return trimmed
    return resolve_runtime_env(source) or "unknown"


def parse_sentry_dsn(raw_dsn: str | None) -> dict[str, str] | None:
    if not isinstance(raw_dsn, str) or not raw_dsn.strip():
        return None
    try:
        parsed = urllib.parse.urlparse(raw_dsn.strip())
    except ValueError:
        return None
    if parsed.scheme not in ("http", "https"):
        return None
    public_key = parsed.username or ""
    path_parts = [p for p in parsed.path.split("/") if p]
    project_id = path_parts[-1] if path_parts else ""
    if not public_key or not project_id or not project_id.isdigit():
        return None
    host = parsed.netloc.rsplit("@", 1)[-1]
    if not host:
        return None
    prefix = "/" + "/".join(path_parts[:-1]) if len(path_parts) > 1 else ""
    return {
        "envelope_url": f"{parsed.scheme}://{host}{prefix}/api/{project_id}/envelope/",
        "public_key": public_key,
        "host": host,
        "project_id": project_id,
    }


def build_etl_prometheus_lines(
    *,
    env_label: str,
    domain_id: str,
    command: str,
    ok: bool,
    gates_passed: bool,
    duration_seconds: float,
    timestamp_seconds: float | None = None,
) -> str:
    safe_env = _sanitize_label(env_label)
    safe_domain = _sanitize_label(domain_id)
    safe_cmd = _sanitize_label(command)
    ts = int(time.time() if timestamp_seconds is None else timestamp_seconds)
    dur = max(0.0, float(duration_seconds))
    labels = f'env="{safe_env}",domain="{safe_domain}",command="{safe_cmd}"'
    return "\n".join(
        [
            f"local_bi_etl_last_run_status{{{labels}}} {1 if ok else 0}",
            f"local_bi_etl_gates_passed{{{labels}}} {1 if gates_passed else 0}",
            f"local_bi_etl_last_run_duration_seconds{{{labels}}} {dur:.3f}",
            f"local_bi_etl_last_run_timestamp_seconds{{{labels}}} {ts}",
            "",
        ]
    )


def build_sentry_envelope(
    *,
    message: str,
    environment: str,
    runtime_env: str,
    command: str,
    domain_id: str,
    extra: Mapping[str, Any] | None = None,
    level: str = "error",
) -> str:
    event_id = uuid.uuid4().hex
    now_iso = dt.datetime.now(dt.timezone.utc).isoformat().replace("+00:00", "Z")
    header = json.dumps({"event_id": event_id, "sent_at": now_iso})
    item_header = json.dumps({"type": "event"})
    payload = json.dumps(
        {
            "event_id": event_id,
            "timestamp": int(time.time()),
            "platform": "python",
            "level": level,
            "environment": environment,
            "server_name": "local-bi-pipeline",
            "tags": {
                "env": runtime_env,
                "component": "pipeline",
                "command": command,
                "domain": domain_id,
            },
            "message": {"formatted": message},
            "extra": dict(extra or {}),
        }
    )
    return f"{header}\n{item_header}\n{payload}\n"


def push_victoriametrics_metrics(
    *,
    vm_endpoint: str,
    body: str,
    timeout_seconds: float = _DEFAULT_TIMEOUT_SECONDS,
) -> bool:
    base = vm_endpoint.strip().rstrip("/")
    if not base.startswith(("http://", "https://")):
        return False
    url = f"{base}/api/v1/import/prometheus"
    req = urllib.request.Request(
        url,
        data=body.encode("utf-8"),
        headers={"Content-Type": "text/plain; charset=utf-8"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout_seconds) as resp:
            return 200 <= getattr(resp, "status", 0) < 300
    except Exception:
        return False


def send_glitchtip_event(
    *,
    raw_dsn: str,
    envelope_body: str,
    timeout_seconds: float = _DEFAULT_TIMEOUT_SECONDS,
) -> bool:
    parsed = parse_sentry_dsn(raw_dsn)
    if not parsed:
        return False
    auth = (
        f"Sentry sentry_version=7, sentry_client=local-bi-pipeline/1.0, "
        f"sentry_key={parsed['public_key']}"
    )
    req = urllib.request.Request(
        parsed["envelope_url"],
        data=envelope_body.encode("utf-8"),
        headers={
            "Content-Type": "application/x-sentry-envelope",
            "X-Sentry-Auth": auth,
        },
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout_seconds) as resp:
            return 200 <= getattr(resp, "status", 0) < 300
    except Exception:
        return False


def emit_etl_observability(
    *,
    command: str,
    domain_id: str,
    ok: bool,
    gates_passed: bool,
    dry_run: bool,
    duration_seconds: float,
    error_message: str | None = None,
    env: Mapping[str, str] | None = None,
) -> dict[str, Any]:
    """Emit structured stderr log with `env`, push VM metrics, and report failures to GlitchTip."""
    source = os.environ if env is None else env
    runtime_env = resolve_runtime_env(source)
    result: dict[str, Any] = {
        "env": runtime_env,
        "metrics_pushed": False,
        "sentry_sent": False,
    }
    if not runtime_env:
        return result

    try:
        sentry_env = resolve_sentry_environment(source)
        vm_endpoint = (source.get("VICTORIA_METRICS_ENDPOINT") or "").strip()
        raw_dsn = (source.get("SENTRY_DSN") or source.get("GLITCHTIP_DSN") or "").strip()

        if not dry_run and vm_endpoint:
            prom_body = build_etl_prometheus_lines(
                env_label=runtime_env,
                domain_id=domain_id,
                command=command,
                ok=ok,
                gates_passed=gates_passed,
                duration_seconds=duration_seconds,
            )
            result["metrics_pushed"] = push_victoriametrics_metrics(
                vm_endpoint=vm_endpoint,
                body=prom_body,
            )

        if not dry_run and not ok and raw_dsn:
            envelope = build_sentry_envelope(
                message=error_message or f"ETL command {command} failed for domain {domain_id}",
                environment=sentry_env,
                runtime_env=runtime_env,
                command=command,
                domain_id=domain_id,
                extra={
                    "gates_passed": gates_passed,
                    "duration_seconds": round(max(0.0, float(duration_seconds)), 3),
                },
            )
            result["sentry_sent"] = send_glitchtip_event(
                raw_dsn=raw_dsn,
                envelope_body=envelope,
            )

        sys.stderr.write(
            json.dumps(
                {
                    "event": "etl_batch_telemetry",
                    "env": runtime_env,
                    "domain_id": domain_id,
                    "command": command,
                    "ok": bool(ok),
                    "gates_passed": bool(gates_passed),
                    "dry_run": bool(dry_run),
                    "duration_seconds": round(max(0.0, float(duration_seconds)), 3),
                    "metrics_pushed": result["metrics_pushed"],
                    "sentry_configured": bool(parse_sentry_dsn(raw_dsn)),
                    "sentry_environment": sentry_env,
                    "sentry_sent": result["sentry_sent"],
                },
                ensure_ascii=False,
            )
            + "\n"
        )
    except Exception:
        pass
    return result
