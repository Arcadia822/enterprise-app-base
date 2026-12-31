#!/usr/bin/env node
/**
 * Concurrent local development runner for API + Web.
 *
 * Spawns `pnpm run dev:api` and `pnpm run dev` together with `[api]` / `[web]`
 * prefixed output, defaults `BI_ACTIVE_DOMAIN` and `VITE_BI_DOMAIN` to
 * `template-demo` when unset, and forwards SIGINT/SIGTERM cleanly so no orphan
 * child process survives exit.
 */

import { spawn } from 'node:child_process';

const DEFAULT_DOMAIN = 'template-demo';
const SHUTDOWN_GRACE_MS = 3_000;

const sharedEnv = {
  ...process.env,
  BI_ACTIVE_DOMAIN: process.env.BI_ACTIVE_DOMAIN || DEFAULT_DOMAIN,
  VITE_BI_DOMAIN: process.env.VITE_BI_DOMAIN || DEFAULT_DOMAIN,
};

const isWindows = process.platform === 'win32';
const pnpmBin = isWindows ? 'pnpm.cmd' : 'pnpm';

const children = [];
let shuttingDown = false;
let exitCode = 0;

function attachPrefixedStream(stream, prefix, target) {
  let buffer = '';
  stream.setEncoding('utf8');
  stream.on('data', (chunk) => {
    buffer += chunk;
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? '';
    for (const line of lines) {
      target.write(`${prefix} ${line}\n`);
    }
  });
  stream.on('end', () => {
    if (buffer.length > 0) {
      target.write(`${prefix} ${buffer}\n`);
      buffer = '';
    }
  });
}

function signalChild(entry, signal) {
  const { child } = entry;
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  try {
    if (!isWindows) {
      // Negative PID targets the detached process group so nested pnpm/vite/bun children exit too.
      process.kill(-child.pid, signal);
    } else {
      child.kill(signal);
    }
  } catch (err) {
    if (err && typeof err === 'object' && err.code === 'ESRCH') {
      return;
    }
    try {
      child.kill(signal);
    } catch {
      // Child already exited.
    }
  }
}

function shutdown(signal, code) {
  if (shuttingDown) return;
  shuttingDown = true;
  exitCode = code;

  for (const entry of children) {
    signalChild(entry, signal);
  }

  const timer = setTimeout(() => {
    for (const entry of children) {
      signalChild(entry, 'SIGKILL');
    }
    process.exit(exitCode);
  }, SHUTDOWN_GRACE_MS);
  timer.unref();
}

function startService(name, scriptName) {
  const prefix = `[${name}]`;
  const child = spawn(pnpmBin, ['run', scriptName], {
    env: sharedEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: !isWindows,
  });
  const entry = { name, child, exited: false };
  children.push(entry);

  if (child.stdout) attachPrefixedStream(child.stdout, prefix, process.stdout);
  if (child.stderr) attachPrefixedStream(child.stderr, prefix, process.stderr);

  child.on('error', (err) => {
    process.stderr.write(`${prefix} failed to start: ${err.message}\n`);
    entry.exited = true;
    shutdown('SIGTERM', 1);
  });

  child.on('exit', (code, signal) => {
    entry.exited = true;
    if (!shuttingDown) {
      const reason = signal ? `signal ${signal}` : `code ${code ?? 0}`;
      process.stderr.write(`${prefix} exited with ${reason}; stopping sibling service.\n`);
      shutdown('SIGTERM', typeof code === 'number' ? code : 1);
      return;
    }
    if (children.every((c) => c.exited)) {
      process.exit(exitCode);
    }
  });
}

process.stdout.write(
  `[dev:all] starting api + web with BI_ACTIVE_DOMAIN=${sharedEnv.BI_ACTIVE_DOMAIN} VITE_BI_DOMAIN=${sharedEnv.VITE_BI_DOMAIN}\n`,
);

process.on('SIGINT', () => shutdown('SIGINT', 130));
process.on('SIGTERM', () => shutdown('SIGTERM', 143));

startService('api', 'dev:api');
startService('web', 'dev');
