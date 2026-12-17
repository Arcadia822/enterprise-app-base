#!/usr/bin/env node
/**
 * K8s pod entrypoint for app-base API container.
 *
 * apps/api/src/server.ts binds to 127.0.0.1 for local-first safety; in Kubernetes,
 * kubelet probes and Service endpoints connect via <PodIP>:3001. This lightweight
 * stdlib-only proxy binds 0.0.0.0:${API_PORT:-3001}, forwards all HTTP traffic to
 * the child `bun apps/api/src/server.ts --port ${API_INTERNAL_PORT:-13001}` process,
 * exposes real Prometheus metrics at GET /metrics for VictoriaMetrics scraping,
 * and propagates SIGTERM/SIGINT for zero-downtime preStop drain.
 */

import { spawn } from 'node:child_process';
import http from 'node:http';

const publicPort = Number(process.env.API_PORT || '3001');
const internalPort = Number(process.env.API_INTERNAL_PORT || '13001');
const startedAtMs = Date.now();

let totalRequests = 0;
let proxyErrors = 0;
let inFlight = 0;
let shuttingDown = false;

const childEnv = {
  ...process.env,
  API_PORT: String(internalPort),
};

const child = spawn('bun', ['apps/api/src/server.ts', '--port', String(internalPort)], {
  env: childEnv,
  stdio: 'inherit',
});

child.on('exit', (code, signal) => {
  if (!shuttingDown) {
    process.stderr.write(`[api-entrypoint] child exited unexpectedly (code=${code}, signal=${signal})\n`);
    process.exit(code ?? 1);
  }
  process.exit(0);
});

function renderMetrics() {
  const uptimeSeconds = ((Date.now() - startedAtMs) / 1000).toFixed(3);
  return [
    '# HELP app_base_api_up 1 if the API proxy entrypoint is running.',
    '# TYPE app_base_api_up gauge',
    'app_base_api_up 1',
    '# HELP app_base_api_uptime_seconds Entrypoint uptime in seconds.',
    '# TYPE app_base_api_uptime_seconds gauge',
    `app_base_api_uptime_seconds ${uptimeSeconds}`,
    '# HELP app_base_api_http_requests_total Total HTTP requests handled by API pod.',
    '# TYPE app_base_api_http_requests_total counter',
    `app_base_api_http_requests_total ${totalRequests}`,
    '# HELP app_base_api_http_in_flight Current in-flight HTTP requests.',
    '# TYPE app_base_api_http_in_flight gauge',
    `app_base_api_http_in_flight ${inFlight}`,
    '# HELP app_base_api_proxy_errors_total Upstream loopback proxy errors.',
    '# TYPE app_base_api_proxy_errors_total counter',
    `app_base_api_proxy_errors_total ${proxyErrors}`,
    '',
  ].join('\n');
}

const server = http.createServer((req, res) => {
  totalRequests += 1;
  if (req.method === 'GET' && req.url === '/metrics') {
    const body = renderMetrics();
    res.writeHead(200, {
      'content-type': 'text/plain; version=0.0.4; charset=utf-8',
      'content-length': Buffer.byteLength(body),
    });
    res.end(body);
    return;
  }

  inFlight += 1;
  let finished = false;
  const done = () => {
    if (!finished) {
      finished = true;
      inFlight = Math.max(0, inFlight - 1);
    }
  };

  const proxyReq = http.request(
    {
      hostname: '127.0.0.1',
      port: internalPort,
      path: req.url,
      method: req.method,
      headers: req.headers,
    },
    (proxyRes) => {
      res.writeHead(proxyRes.statusCode || 502, proxyRes.headers);
      proxyRes.pipe(res);
      proxyRes.on('end', done);
      proxyRes.on('close', done);
    },
  );

  proxyReq.on('error', () => {
    proxyErrors += 1;
    done();
    if (!res.headersSent) {
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'UPSTREAM_STARTING' }));
    }
  });

  req.pipe(proxyReq);
});

server.listen(publicPort, '0.0.0.0', () => {
  process.stdout.write(`[api-entrypoint] listening on 0.0.0.0:${publicPort} -> 127.0.0.1:${internalPort}\n`);
});

function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  server.close(() => {
    child.kill(signal);
  });
  setTimeout(() => {
    child.kill('SIGKILL');
    process.exit(0);
  }, 20_000).unref();
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
