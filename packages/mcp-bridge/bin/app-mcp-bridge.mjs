#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const cliEntryUrl = new URL('../src/cli.ts', import.meta.url);

try {
  const mod = await import(cliEntryUrl.href);
  const exitCode = await mod.runCli(process.argv.slice(2));
  if (typeof exitCode === 'number' && exitCode !== 0) {
    process.exitCode = exitCode;
  }
} catch (error) {
  const errCode = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
  const alreadyRetried =
    process.env.APP_MCP_BRIDGE_STRIP_TYPES_RETRY === '1' ||
    process.env.BI_MCP_BRIDGE_STRIP_TYPES_RETRY === '1';
  if (
    !alreadyRetried &&
    typeof process.versions?.node === 'string' &&
    !('Bun' in globalThis) &&
    (errCode === 'ERR_UNKNOWN_FILE_EXTENSION' || errCode === 'ERR_MODULE_NOT_FOUND')
  ) {
    const selfPath = fileURLToPath(import.meta.url);
    const child = spawnSync(
      process.execPath,
      ['--experimental-strip-types', selfPath, ...process.argv.slice(2)],
      {
        stdio: 'inherit',
        env: { ...process.env, APP_MCP_BRIDGE_STRIP_TYPES_RETRY: '1' },
      },
    );
    process.exit(child.status ?? 1);
  }
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`app-mcp-bridge fatal error: ${message}\n`);
  process.exit(1);
}
