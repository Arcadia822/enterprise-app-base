#!/usr/bin/env node
/**
 * K8s pod entrypoint for app-base API container.
 *
 * apps/api/src/server.ts binds to 127.0.0.1 for local-first safety; in Kubernetes,
 * kubelet probes and Service endpoints connect via <PodIP>:3001. This lightweight
 * stdlib-only proxy binds 0.0.0.0:${API_PORT:-3001}, forwards all HTTP traffic to
 * the child `bun apps/api/src/server.ts --port ${API_INTERNAL_PORT:-13001}` process,
 * exposes real Prometheus metrics at GET /metrics for VictoriaMetrics scraping
 * with explicit `env` labels, emits structured JSON lifecycle logs with `env`,
 * forwards runtime error envelopes to GlitchTip/Sentry when configured,
 * and propagates SIGTERM/SIGINT for zero-downtime preStop drain.
 */

import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import http from 'node:http';
import { pathToFileURL } from 'node:url';

const SAFE_ENV_RE = /^[a-zA-Z0-9_.-]+$/;
const SENTRY_RATE_LIMIT_MS = 60_000;
const MAX_SENTRY_RATE_LIMIT_KEYS = 256;
const SENTRY_TIMEOUT_MS = 3_000;

export function resolveRuntimeEnv(env = process.env) {
  const candidates = [env.APP_ENV, env.BI_ENV, env.SENTRY_ENVIRONMENT];
  for (const raw of candidates) {
    if (typeof raw === 'string') {
      const trimmed = raw.trim();
      if (trimmed.length > 0 && SAFE_ENV_RE.test(trimmed)) {
        return trimmed;
      }
    }
  }
  const nodeEnv = typeof env.NODE_ENV === 'string' ? env.NODE_ENV.trim() : '';
  if (nodeEnv === 'production') return 'prod';
  if (nodeEnv.length > 0 && SAFE_ENV_RE.test(nodeEnv)) return nodeEnv;
  return 'unknown';
}

export function resolveSentryEnvironment(env = process.env) {
  const explicit = typeof env.SENTRY_ENVIRONMENT === 'string' ? env.SENTRY_ENVIRONMENT.trim() : '';
  if (explicit.length > 0 && SAFE_ENV_RE.test(explicit)) {
    return explicit;
  }
  return resolveRuntimeEnv(env);
}

export function parseSentryDsn(rawDsn) {
  if (typeof rawDsn !== 'string' || rawDsn.trim().length === 0) {
    return null;
  }
  try {
    const parsed = new URL(rawDsn.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    const publicKey = parsed.username;
    const pathParts = parsed.pathname.split('/').filter(Boolean);
    const projectId = pathParts[pathParts.length - 1] || '';
    if (!publicKey || !projectId || !/^[0-9]+$/.test(projectId)) {
      return null;
    }
    const basePath = pathParts.slice(0, -1).join('/');
    const prefix = basePath ? `/${basePath}` : '';
    return {
      envelopeUrl: `${parsed.protocol}//${parsed.host}${prefix}/api/${projectId}/envelope/`,
      publicKey,
      host: parsed.host,
      projectId,
    };
  } catch {
    return null;
  }
}

export function buildSentryEnvelope({ message, environment, runtimeEnv, category, extra = {}, level = 'error' }) {
  const eventId = crypto.randomUUID().replace(/-/g, '');
  const nowIso = new Date().toISOString();
  const header = JSON.stringify({ event_id: eventId, sent_at: nowIso });
  const itemHeader = JSON.stringify({ type: 'event' });
  const payload = JSON.stringify({
    event_id: eventId,
    timestamp: Math.floor(Date.now() / 1000),
    platform: 'node',
    level,
    environment,
    server_name: 'app-base-api',
    tags: {
      env: runtimeEnv,
      component: 'api',
      category,
    },
    message: { formatted: message },
    extra,
  });
  return `${header}\n${itemHeader}\n${payload}\n`;
}

export function sanitizePath(rawUrl) {
  if (typeof rawUrl !== 'string' || rawUrl.length === 0) return '/';
  return rawUrl.split(/[?#]/, 1)[0] || '/';
}

export function toSafeRouteGroup(rawUrl) {
  const clean = sanitizePath(rawUrl);
  const segments = clean.split('/').filter(Boolean);
  return segments.length > 0 ? `/${segments.slice(0, 2).join('/')}` : '/';
}

export function renderMetrics({
  runtimeEnv,
  uptimeSeconds,
  totalRequests,
  inFlight,
  proxyErrors,
  responsesByClass,
}) {
  const envLabel = SAFE_ENV_RE.test(runtimeEnv) ? runtimeEnv : 'unknown';
  const r2xx = responsesByClass?.['2xx'] ?? 0;
  const r3xx = responsesByClass?.['3xx'] ?? 0;
  const r4xx = responsesByClass?.['4xx'] ?? 0;
  const r5xx = responsesByClass?.['5xx'] ?? 0;
  return [
    '# HELP app_base_api_up 1 if the API proxy entrypoint is running.',
    '# TYPE app_base_api_up gauge',
    `app_base_api_up{env="${envLabel}"} 1`,
    '# HELP app_base_api_uptime_seconds Entrypoint uptime in seconds.',
    '# TYPE app_base_api_uptime_seconds gauge',
    `app_base_api_uptime_seconds{env="${envLabel}"} ${uptimeSeconds}`,
    '# HELP app_base_api_http_requests_total Total HTTP requests handled by API pod.',
    '# TYPE app_base_api_http_requests_total counter',
    `app_base_api_http_requests_total{env="${envLabel}"} ${totalRequests}`,
    '# HELP app_base_api_http_responses_total Total proxied HTTP responses by status class.',
    '# TYPE app_base_api_http_responses_total counter',
    `app_base_api_http_responses_total{env="${envLabel}",status_class="2xx"} ${r2xx}`,
    `app_base_api_http_responses_total{env="${envLabel}",status_class="3xx"} ${r3xx}`,
    `app_base_api_http_responses_total{env="${envLabel}",status_class="4xx"} ${r4xx}`,
    `app_base_api_http_responses_total{env="${envLabel}",status_class="5xx"} ${r5xx}`,
    '# HELP app_base_api_http_in_flight Current in-flight HTTP requests.',
    '# TYPE app_base_api_http_in_flight gauge',
    `app_base_api_http_in_flight{env="${envLabel}"} ${inFlight}`,
    '# HELP app_base_api_proxy_errors_total Upstream loopback proxy errors.',
    '# TYPE app_base_api_proxy_errors_total counter',
    `app_base_api_proxy_errors_total{env="${envLabel}"} ${proxyErrors}`,
    '',
  ].join('\n');
}

function writeLog(stream, payload) {
  stream.write(`${JSON.stringify(payload)}\n`);
}

function startEntrypoint() {
  const publicPort = Number(process.env.API_PORT || '3001');
  const internalPort = Number(process.env.API_INTERNAL_PORT || '13001');
  const runtimeEnv = resolveRuntimeEnv(process.env);
  const sentryEnvironment = resolveSentryEnvironment(process.env);
  const sentryConfig = parseSentryDsn(process.env.SENTRY_DSN || process.env.GLITCHTIP_DSN || '');
  const startedAtMs = Date.now();
  const lastSentByKey = new Map();

  let totalRequests = 0;
  let proxyErrors = 0;
  let inFlight = 0;
  let shuttingDown = false;
  const responsesByClass = { '2xx': 0, '3xx': 0, '4xx': 0, '5xx': 0 };

  function reportSentryEvent(category, message, extra = {}) {
    if (!sentryConfig) return;
    const now = Date.now();
    const prev = lastSentByKey.get(category) ?? 0;
    if (now - prev < SENTRY_RATE_LIMIT_MS) return;
    if (lastSentByKey.size >= MAX_SENTRY_RATE_LIMIT_KEYS) {
      for (const [k, ts] of lastSentByKey) {
        if (now - ts >= SENTRY_RATE_LIMIT_MS) {
          lastSentByKey.delete(k);
        }
      }
      while (lastSentByKey.size >= MAX_SENTRY_RATE_LIMIT_KEYS) {
        const oldestKey = lastSentByKey.keys().next().value;
        if (oldestKey === undefined) break;
        lastSentByKey.delete(oldestKey);
      }
    }
    lastSentByKey.set(category, now);
    const body = buildSentryEnvelope({
      message,
      environment: sentryEnvironment,
      runtimeEnv,
      category,
      extra,
    });
    fetch(sentryConfig.envelopeUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-sentry-envelope',
        'x-sentry-auth': `Sentry sentry_version=7, sentry_client=app-base-api-entrypoint/1.0, sentry_key=${sentryConfig.publicKey}`,
      },
      body,
      signal: AbortSignal.timeout(SENTRY_TIMEOUT_MS),
    }).catch(() => {});
  }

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
      writeLog(process.stderr, {
        event: 'api_entrypoint_child_exit',
        env: runtimeEnv,
        code,
        signal,
      });
      reportSentryEvent('child_exit', `API child exited unexpectedly (code=${code}, signal=${signal})`, {
        code,
        signal,
      });
      setTimeout(() => process.exit(code ?? 1), 200).unref();
      return;
    }
    process.exit(0);
  });

  const server = http.createServer((req, res) => {
    totalRequests += 1;
    if (req.method === 'GET' && sanitizePath(req.url) === '/metrics') {
      const uptimeSeconds = ((Date.now() - startedAtMs) / 1000).toFixed(3);
      const body = renderMetrics({
        runtimeEnv,
        uptimeSeconds,
        totalRequests,
        inFlight,
        proxyErrors,
        responsesByClass,
      });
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

    const reqMethod = req.method || 'GET';
    const safeRouteGroup = toSafeRouteGroup(req.url);

    const proxyReq = http.request(
      {
        hostname: '127.0.0.1',
        port: internalPort,
        path: req.url,
        method: reqMethod,
        headers: req.headers,
      },
      (proxyRes) => {
        const status = proxyRes.statusCode || 502;
        if (status >= 200 && status < 300) responsesByClass['2xx'] += 1;
        else if (status >= 300 && status < 400) responsesByClass['3xx'] += 1;
        else if (status >= 400 && status < 500) responsesByClass['4xx'] += 1;
        else if (status >= 500) {
          responsesByClass['5xx'] += 1;
          reportSentryEvent(
            `http_5xx:${reqMethod}:${safeRouteGroup}`,
            `API returned HTTP ${status} on ${reqMethod} ${safeRouteGroup}`,
            { method: reqMethod, routeGroup: safeRouteGroup, status },
          );
        }
        res.writeHead(status, proxyRes.headers);
        proxyRes.pipe(res);
        proxyRes.on('end', done);
        proxyRes.on('close', done);
      },
    );

    proxyReq.on('error', () => {
      proxyErrors += 1;
      responsesByClass['5xx'] += 1;
      done();
      writeLog(process.stderr, {
        event: 'api_entrypoint_proxy_error',
        env: runtimeEnv,
        method: reqMethod,
        routeGroup: safeRouteGroup,
      });
      reportSentryEvent(
        `proxy_error:${safeRouteGroup}`,
        `Upstream loopback proxy error on ${reqMethod} ${safeRouteGroup}`,
        { method: reqMethod, routeGroup: safeRouteGroup },
      );
      if (!res.headersSent) {
        res.writeHead(503, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'UPSTREAM_STARTING' }));
      }
    });

    req.pipe(proxyReq);
  });

  server.listen(publicPort, '0.0.0.0', () => {
    writeLog(process.stdout, {
      event: 'api_entrypoint_listening',
      env: runtimeEnv,
      listen: `0.0.0.0:${publicPort}`,
      upstream: `127.0.0.1:${internalPort}`,
      sentryConfigured: Boolean(sentryConfig),
      sentryEnvironment,
      ...(sentryConfig
        ? { sentryHost: sentryConfig.host, sentryProjectId: sentryConfig.projectId }
        : {}),
    });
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
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  startEntrypoint();
}
