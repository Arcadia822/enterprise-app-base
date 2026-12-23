#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function readDotEnv(filePath) {
  const out = {};
  if (!existsSync(filePath)) return out;
  for (const rawLine of readFileSync(filePath, 'utf8').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) out[key] = value;
  }
  return out;
}

function probePort(port) {
  return new Promise((resolve) => {
    const srv = createServer();
    srv.once('error', () => resolve(false));
    srv.once('listening', () => srv.close(() => resolve(true)));
    srv.listen(port, '127.0.0.1');
  });
}

async function findFreePort(start) {
  for (let port = start; port < start + 200; port += 1) {
    if (await probePort(port)) return port;
  }
  throw new Error(`No free port found near ${start}`);
}

const fileEnv = readDotEnv(path.join(REPO_ROOT, '.env'));
const env = { ...fileEnv, ...process.env };

const webPort = Number(env.PORT || env.WEB_PREVIEW_PORT || 4173);
let apiPort = env.API_PORT ? Number(env.API_PORT) : undefined;
if (!apiPort || apiPort === webPort || !(await probePort(apiPort))) {
  apiPort = await findFreePort(webPort + 1);
}

const domainId = env.VITE_BI_DOMAIN || env.BI_ACTIVE_DOMAIN || 'template-demo';
const children = [];
let shuttingDown = false;

function shutdown(code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  for (const child of children) {
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
    }
  }
  const timer = setTimeout(() => process.exit(code), 1500);
  timer.unref?.();
}

function spawnChild(command, args, extraEnv) {
  const child = spawn(command, args, {
    cwd: REPO_ROOT,
    stdio: 'inherit',
    env: { ...env, ...extraEnv },
  });
  children.push(child);
  child.once('exit', (code, signal) => {
    if (!shuttingDown && (code ?? 0) !== 0) {
      console.error(
        `[preview] ${command} exited unexpectedly (${signal ?? code ?? 'unknown'})`,
      );
      shutdown(code ?? 1);
    }
  });
  return child;
}

spawnChild(
  'bun',
  ['apps/api/src/server.ts', '--port', String(apiPort)],
  { BI_ACTIVE_DOMAIN: domainId, API_PORT: String(apiPort) },
);

spawnChild(
  'pnpm',
  ['--filter', '@local-bi/web', 'preview', '--host', '127.0.0.1', '--port', String(webPort), '--strictPort'],
  {
    PORT: String(webPort),
    WEB_PREVIEW_PORT: String(webPort),
    API_PORT: String(apiPort),
    VITE_BI_DOMAIN: domainId,
  },
);

console.log(
  `[preview] API http://127.0.0.1:${apiPort} · Web http://127.0.0.1:${webPort} (domain: ${domainId})`,
);

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => shutdown(0));
}
