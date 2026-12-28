"""Tests for preview/prod observability env labeling, vmagent scrape config, API entrypoint, and ETL telemetry."""

from __future__ import annotations

import http.server
import io
import json
import shutil
import subprocess
import threading
import unittest
from contextlib import redirect_stderr
from pathlib import Path
from typing import Any

from pipeline.observability import (
    build_etl_prometheus_lines,
    build_sentry_envelope,
    emit_etl_observability,
    parse_sentry_dsn,
    resolve_runtime_env,
    resolve_sentry_environment,
)

REPO_ROOT = Path(__file__).resolve().parents[3]
K8S_ROOT = REPO_ROOT / "deploy" / "k8s"
DOCKER_ROOT = REPO_ROOT / "deploy" / "docker"


class _MockObservabilityHandler(http.server.BaseHTTPRequestHandler):
    received: list[dict[str, Any]] = []

    def do_POST(self) -> None:  # noqa: N802
        length = int(self.headers.get("Content-Length", "0"))
        body = self.rfile.read(length).decode("utf-8", errors="replace")
        self.__class__.received.append(
            {
                "path": self.path,
                "content_type": self.headers.get("Content-Type", ""),
                "sentry_auth": self.headers.get("X-Sentry-Auth", ""),
                "body": body,
            }
        )
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(b'{"id":"evt123"}')

    def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
        return


class TestObservabilityEnv(unittest.TestCase):
    def test_01_pipeline_observability_helpers(self) -> None:
        self.assertEqual(
            resolve_runtime_env({"APP_ENV": "preview", "BI_ENV": "prod"}),
            "preview",
        )
        self.assertEqual(
            resolve_runtime_env({"APP_ENV": "", "BI_ENV": "prod", "SENTRY_ENVIRONMENT": "staging"}),
            "prod",
        )
        self.assertIsNone(resolve_runtime_env({}))
        self.assertEqual(
            resolve_sentry_environment({"APP_ENV": "preview", "SENTRY_ENVIRONMENT": "preview"}),
            "preview",
        )

        parsed = parse_sentry_dsn("http://pubsecretkey@glitchtip-web.observability.svc.cluster.local:8000/1")
        self.assertIsNotNone(parsed)
        assert parsed is not None
        self.assertEqual(
            parsed["envelope_url"],
            "http://glitchtip-web.observability.svc.cluster.local:8000/api/1/envelope/",
        )
        self.assertEqual(parsed["project_id"], "1")
        self.assertIsNone(parse_sentry_dsn("not-a-dsn"))

        prom = build_etl_prometheus_lines(
            env_label="preview",
            domain_id="template-demo",
            command="daily-run",
            ok=True,
            gates_passed=True,
            duration_seconds=12.345,
            timestamp_seconds=1798430400,
        )
        self.assertIn('local_bi_etl_last_run_status{env="preview",domain="template-demo",command="daily-run"} 1', prom)
        self.assertIn('local_bi_etl_gates_passed{env="preview",domain="template-demo",command="daily-run"} 1', prom)
        self.assertIn('local_bi_etl_last_run_duration_seconds{env="preview",domain="template-demo",command="daily-run"} 12.345', prom)

        env_body = build_sentry_envelope(
            message="Gate 3 failed",
            environment="preview",
            runtime_env="preview",
            command="daily-run",
            domain_id="template-demo",
        )
        lines = env_body.strip().splitlines()
        self.assertEqual(len(lines), 3)
        payload = json.loads(lines[2])
        self.assertEqual(payload["environment"], "preview")
        self.assertEqual(payload["tags"]["env"], "preview")
        self.assertEqual(payload["tags"]["component"], "pipeline")

    def test_02_emit_etl_observability_live_loopback_and_no_secret_leak(self) -> None:
        _MockObservabilityHandler.received = []
        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _MockObservabilityHandler)
        port = server.server_address[1]
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            secret_token = "supersecretpublickey999"
            env_map = {
                "APP_ENV": "preview",
                "BI_ENV": "preview",
                "SENTRY_ENVIRONMENT": "preview",
                "VICTORIA_METRICS_ENDPOINT": f"http://127.0.0.1:{port}",
                "SENTRY_DSN": f"http://{secret_token}@127.0.0.1:{port}/1",
            }

            # Dry-run must NOT make network calls
            buf_dry = io.StringIO()
            with redirect_stderr(buf_dry):
                res_dry = emit_etl_observability(
                    command="daily-run",
                    domain_id="template-demo",
                    ok=False,
                    gates_passed=False,
                    dry_run=True,
                    duration_seconds=1.2,
                    error_message="dry run fail",
                    env=env_map,
                )
            self.assertFalse(res_dry["metrics_pushed"])
            self.assertFalse(res_dry["sentry_sent"])
            self.assertEqual(_MockObservabilityHandler.received, [])
            self.assertNotIn(secret_token, buf_dry.getvalue())
            dry_log = json.loads(buf_dry.getvalue().strip())
            self.assertEqual(dry_log["env"], "preview")

            # Real failure run pushes VM metrics AND sends GlitchTip envelope without leaking DSN
            buf_real = io.StringIO()
            with redirect_stderr(buf_real):
                res_real = emit_etl_observability(
                    command="daily-run",
                    domain_id="template-demo",
                    ok=False,
                    gates_passed=False,
                    dry_run=False,
                    duration_seconds=4.5,
                    error_message="synthetic batch error",
                    env=env_map,
                )
            self.assertTrue(res_real["metrics_pushed"])
            self.assertTrue(res_real["sentry_sent"])
            self.assertNotIn(secret_token, buf_real.getvalue())
            self.assertEqual(len(_MockObservabilityHandler.received), 2)
            vm_req = next(r for r in _MockObservabilityHandler.received if r["path"] == "/api/v1/import/prometheus")
            self.assertIn('local_bi_etl_last_run_status{env="preview",domain="template-demo",command="daily-run"} 0', vm_req["body"])
            gt_req = next(r for r in _MockObservabilityHandler.received if r["path"] == "/api/1/envelope/")
            self.assertIn(f"sentry_key={secret_token}", gt_req["sentry_auth"])
            gt_payload = json.loads(gt_req["body"].strip().splitlines()[2])
            self.assertEqual(gt_payload["environment"], "preview")
            self.assertEqual(gt_payload["tags"]["env"], "preview")
        finally:
            server.shutdown()
            server.server_close()

    def test_03_api_entrypoint_metrics_and_sentry_helpers(self) -> None:
        if not shutil.which("node"):
            self.skipTest("node binary not installed")
        entrypoint = DOCKER_ROOT / "api-entrypoint.mjs"
        script = f"""
import assert from 'node:assert/strict';
import {{
  resolveRuntimeEnv,
  resolveSentryEnvironment,
  parseSentryDsn,
  buildSentryEnvelope,
  sanitizePath,
  toSafeRouteGroup,
  renderMetrics,
}} from {json.dumps(entrypoint.as_uri())};

assert.equal(resolveRuntimeEnv({{ APP_ENV: 'preview', NODE_ENV: 'production' }}), 'preview');
assert.equal(resolveRuntimeEnv({{ NODE_ENV: 'production' }}), 'prod');
assert.equal(resolveSentryEnvironment({{ APP_ENV: 'preview', SENTRY_ENVIRONMENT: 'preview' }}), 'preview');

const dsn = parseSentryDsn('http://key123@glitchtip-web.observability.svc.cluster.local:8000/1');
assert.equal(dsn.envelopeUrl, 'http://glitchtip-web.observability.svc.cluster.local:8000/api/1/envelope/');
assert.equal(dsn.projectId, '1');
assert.equal(parseSentryDsn('invalid'), null);
assert.equal(sanitizePath('/api/status?token=secret#frag'), '/api/status');
assert.equal(toSafeRouteGroup('/api/domains/template-demo/users/user@example.com?token=secret'), '/api/domains');
assert.equal(toSafeRouteGroup('/'), '/');

const metrics = renderMetrics({{
  runtimeEnv: 'preview',
  uptimeSeconds: '42.000',
  totalRequests: 10,
  inFlight: 1,
  proxyErrors: 0,
  responsesByClass: {{ '2xx': 8, '3xx': 1, '4xx': 1, '5xx': 0 }},
}});
assert.ok(metrics.includes('app_base_api_up{{env="preview"}} 1'));
assert.ok(metrics.includes('app_base_api_http_requests_total{{env="preview"}} 10'));
assert.ok(metrics.includes('app_base_api_http_responses_total{{env="preview",status_class="2xx"}} 8'));
assert.ok(metrics.includes('app_base_api_http_responses_total{{env="preview",status_class="5xx"}} 0'));

const envStr = buildSentryEnvelope({{
  message: 'boom',
  environment: 'preview',
  runtimeEnv: 'preview',
  category: 'http_5xx',
}});
const parsedPayload = JSON.parse(envStr.trim().split('\\n')[2]);
assert.equal(parsedPayload.environment, 'preview');
assert.equal(parsedPayload.tags.env, 'preview');
console.log('OK');
"""
        proc = subprocess.run(["node", "--input-type=module", "-e", script], capture_output=True, text=True, check=False)
        self.assertEqual(proc.returncode, 0, proc.stderr or proc.stdout)

    def test_04_nginx_metrics_prometheus_format_and_vmagent_config(self) -> None:
        web_conf = (DOCKER_ROOT / "nginx-web.conf").read_text(encoding="utf-8")
        self.assertNotIn("stub_status", web_conf)
        self.assertIn("app_base_web_up 1", web_conf)

        status_conf = (DOCKER_ROOT / "nginx-status.conf").read_text(encoding="utf-8")
        self.assertNotIn("stub_status", status_conf)
        self.assertIn("app_base_status_page_up 1", status_conf)

        vm_cfg = (K8S_ROOT / "observability" / "vmagent-scrape-config.yaml").read_text(encoding="utf-8")
        self.assertIn("name: vmagent-scrape-config", vm_cfg)
        self.assertIn("namespace: observability", vm_cfg)
        self.assertIn("target_label: namespace", vm_cfg)
        self.assertIn("target_label: pod", vm_cfg)
        self.assertIn("target_label: env", vm_cfg)
        self.assertIn("regex: bi-preview", vm_cfg)
        self.assertIn("replacement: preview", vm_cfg)
        self.assertIn("regex: bi-prod", vm_cfg)
        self.assertIn("replacement: prod", vm_cfg)
        self.assertIn("__meta_kubernetes_pod_label_app_base_example_internal_env", vm_cfg)
        self.assertIn("regex: exported_env", vm_cfg)

    def test_05_kustomize_overlays_attach_env_to_configmap_and_pod_templates_without_mutating_selectors(self) -> None:
        if not shutil.which("kubectl") or not shutil.which("bun"):
            self.skipTest("kubectl or bun not installed")

        def parse_yaml_docs(text: str) -> list[dict[str, Any]]:
            script = (
                "const fs = require('node:fs');"
                "const raw = fs.readFileSync(0, 'utf8');"
                "const parts = raw.split(/^---\\s*$/m).map(s => s.trim()).filter(Boolean);"
                "const docs = parts.map(p => Bun.YAML.parse(p)).filter(Boolean);"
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

        for overlay, expected_env in (
            ("preview", "preview"),
            ("prod", "prod"),
            ("preview-blue-green", "preview"),
            ("prod-blue-green", "prod"),
        ):
            rendered = subprocess.check_output(
                ["kubectl", "kustomize", str(K8S_ROOT / "overlays" / overlay)],
                text=True,
                timeout=30,
            )
            parsed_docs = parse_yaml_docs(rendered)
            cms = [
                d for d in parsed_docs
                if d.get("kind") == "ConfigMap" and d.get("metadata", {}).get("name") == "app-base-config"
            ]
            self.assertEqual(len(cms), 1, f"{overlay}: expected app-base-config ConfigMap")
            cm_data = cms[0]["data"]
            self.assertEqual(cm_data.get("APP_ENV"), expected_env)
            self.assertEqual(cm_data.get("BI_ENV"), expected_env)
            self.assertEqual(cm_data.get("SENTRY_ENVIRONMENT"), expected_env)

            deployments = [d for d in parsed_docs if d.get("kind") == "Deployment"]
            self.assertGreaterEqual(len(deployments), 2, f"{overlay}: expected >=2 Deployments")
            for doc in deployments:
                sel = doc["spec"]["selector"]["matchLabels"]
                self.assertNotIn("app-base.example.internal/env", sel, f"{overlay}: must not mutate Deployment selector")
                pod_labels = doc["spec"]["template"]["metadata"]["labels"]
                self.assertEqual(
                    pod_labels.get("app-base.example.internal/env"),
                    expected_env,
                    f"{overlay}: Deployment pod template missing app-base.example.internal/env={expected_env}",
                )

        # Verify bi-etl CronJobs carry explicit APP_ENV/BI_ENV/SENTRY_ENVIRONMENT
        cronjobs: dict[str, Any] = {}
        etl_rendered = subprocess.check_output(
            ["kubectl", "kustomize", str(K8S_ROOT / "namespaces" / "bi-etl")],
            text=True,
            timeout=30,
        )
        for doc in parse_yaml_docs(etl_rendered):
            if doc.get("kind") == "CronJob":
                cronjobs[doc["metadata"]["name"]] = doc
        for cj_name, expected_env in (
            ("app-base-daily-batch", "prod"),
            ("app-base-report-push", "prod"),
        ):
            self.assertIn(cj_name, cronjobs)
            cj = cronjobs[cj_name]
            pod_labels = cj["spec"]["jobTemplate"]["spec"]["template"]["metadata"]["labels"]
            self.assertEqual(pod_labels.get("app-base.example.internal/env"), expected_env)
            env_list = cj["spec"]["jobTemplate"]["spec"]["template"]["spec"]["containers"][0]["env"]
            env_map = {e["name"]: e.get("value") for e in env_list}
            self.assertEqual(env_map.get("APP_ENV"), expected_env)
            self.assertEqual(env_map.get("BI_ENV"), expected_env)
            self.assertEqual(env_map.get("SENTRY_ENVIRONMENT"), expected_env)


if __name__ == "__main__":
    unittest.main()
