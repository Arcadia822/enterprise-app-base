import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  BRIDGE_LOCAL_SERVER_INFO,
  CredentialsFileStore,
  DEFAULT_BRIDGE_CLIENT_ID,
  formatCliHelp,
  LEGACY_BRIDGE_CLIENT_ID,
  parseBridgeCliArgs,
  resolveDefaultAuthFilePath,
  resolveLegacyDefaultAuthFilePath,
  runCli,
} from '../src/index.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));
const NEUTRAL_BIN = join(__dirname, '..', 'bin', 'app-mcp-bridge.mjs');
const LEGACY_BIN = join(__dirname, '..', 'bin', 'bi-mcp-bridge.mjs');

describe('mcp-bridge neutral naming & legacy fallbacks', () => {
  test('uses neutral default client id, server info, and credentials path with legacy helper', () => {
    assert.equal(DEFAULT_BRIDGE_CLIENT_ID, 'app-mcp-cli');
    assert.equal(LEGACY_BRIDGE_CLIENT_ID, 'bi-mcp-cli');
    assert.equal(BRIDGE_LOCAL_SERVER_INFO.name, 'app-mcp-bridge');

    const defaultPath = resolveDefaultAuthFilePath({});
    assert.ok(defaultPath.endsWith(join('.config', 'app-mcp-bridge', 'credentials.json')));
    const legacyPath = resolveLegacyDefaultAuthFilePath();
    assert.ok(legacyPath.endsWith(join('.config', 'local-bi-mcp', 'credentials.json')));

    const help = formatCliHelp();
    assert.ok(help.includes('Usage: app-mcp-bridge'));
    assert.ok(help.includes('legacy alias: bi-mcp-bridge'));
    assert.ok(help.includes('Target MCP server origin'));
    assert.ok(help.includes('APP_MCP_ORIGIN'));
    assert.ok(help.includes('BI_MCP_URL'));
  });

  test('neutral APP_MCP_* env vars take precedence and seamlessly fall back to legacy BI_MCP_*', () => {
    const neutral = parseBridgeCliArgs(['serve'], {
      APP_MCP_ORIGIN: 'https://neutral.example.com',
      APP_MCP_CLIENT_ID: 'neutral-client',
      APP_MCP_SCOPE: 'mcp:read offline_access',
      APP_MCP_ALLOW_WRITE: 'true',
      APP_MCP_CREDENTIALS_PATH: '/tmp/neutral-creds.json',
      BI_MCP_URL: 'https://legacy.example.com',
      BI_MCP_CLIENT_NAME: 'legacy-client',
      BI_MCP_AUTH_FILE: '/tmp/legacy-creds.json',
    });
    assert.equal(neutral.url, 'https://neutral.example.com');
    assert.equal(neutral.clientName, 'neutral-client');
    assert.equal(neutral.allowWrite, true);
    assert.ok(neutral.scope.includes('mcp:write'));
    assert.ok(neutral.authFile.endsWith('neutral-creds.json'));

    const legacy = parseBridgeCliArgs(['serve'], {
      BI_MCP_URL: 'https://legacy.example.com',
      BI_MCP_CLIENT_NAME: 'legacy-client',
      BI_MCP_SCOPE: 'mcp:read',
      BI_MCP_ALLOW_WRITE: '1',
      BI_MCP_AUTH_FILE: '/tmp/legacy-creds.json',
    });
    assert.equal(legacy.url, 'https://legacy.example.com');
    assert.equal(legacy.clientName, 'legacy-client');
    assert.equal(legacy.allowWrite, true);
    assert.ok(legacy.scope.includes('mcp:write'));
    assert.ok(legacy.authFile.endsWith('legacy-creds.json'));

    const missingErr = new PassThrough();
    let errBuf = '';
    missingErr.on('data', (c) => {
      errBuf += c.toString('utf8');
    });
    return runCli(['status'], { env: {}, stdout: new PassThrough(), stderr: missingErr }).then(
      (code) => {
        assert.equal(code, 2);
        assert.ok(errBuf.includes('APP_MCP_ORIGIN'));
        assert.ok(errBuf.includes('BI_MCP_URL'));
      },
    );
  });

  test('CredentialsFileStore reads legacy fallback file without overwriting it and lets primary win', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'app-mcp-bridge-fallback-'));
    try {
      const primaryPath = join(tmpDir, 'app-mcp-bridge', 'credentials.json');
      const legacyPath = join(tmpDir, 'local-bi-mcp', 'credentials.json');

      const legacyWriter = new CredentialsFileStore(legacyPath);
      await legacyWriter.save('https://alpha.example.com', {
        accessToken: 'legacy-access-a',
        refreshToken: 'legacy-refresh-a',
        expiresAtMs: 2_000_000_000_000,
        scope: 'mcp:read offline_access',
        clientId: 'bi-mcp-cli',
        updatedAt: '2026-12-01T00:00:00.000Z',
      });
      await legacyWriter.save('https://beta.example.com', {
        accessToken: 'legacy-access-b',
        refreshToken: 'legacy-refresh-b',
        expiresAtMs: 2_000_000_000_000,
        scope: 'mcp:read offline_access',
        clientId: 'bi-mcp-cli',
        updatedAt: '2026-12-01T00:00:00.000Z',
      });

      const store = new CredentialsFileStore(primaryPath, { fallbackFilePaths: [legacyPath] });
      const loadedLegacy = await store.load('https://alpha.example.com');
      assert.equal(loadedLegacy?.accessToken, 'legacy-access-a');
      assert.equal(loadedLegacy?.clientId, 'bi-mcp-cli');

      await store.save('https://alpha.example.com', {
        accessToken: 'primary-access-a',
        refreshToken: 'primary-refresh-a',
        expiresAtMs: 2_000_000_000_000,
        scope: 'mcp:read mcp:write offline_access',
        clientId: 'app-mcp-cli',
        updatedAt: '2026-12-31T00:00:00.000Z',
      });

      // Primary shadows legacy for alpha, while beta still falls back to legacy
      assert.equal((await store.load('https://alpha.example.com'))?.accessToken, 'primary-access-a');
      assert.equal((await store.load('https://beta.example.com'))?.accessToken, 'legacy-access-b');
      // Legacy file itself stays untouched
      assert.equal(
        (await legacyWriter.load('https://alpha.example.com'))?.accessToken,
        'legacy-access-a',
      );
      const merged = await store.loadAll();
      assert.equal(merged['https://alpha.example.com']?.accessToken, 'primary-access-a');
      assert.equal(merged['https://beta.example.com']?.accessToken, 'legacy-access-b');
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('both app-mcp-bridge and legacy bi-mcp-bridge bin entrypoints execute cleanly', () => {
    for (const binPath of [NEUTRAL_BIN, LEGACY_BIN]) {
      const res = spawnSync(process.execPath, [binPath, '--help'], { encoding: 'utf8' });
      assert.equal(res.status, 0, `Expected ${binPath} --help to exit 0 (stderr: ${res.stderr})`);
      assert.ok(res.stdout.includes('Usage: app-mcp-bridge'));
    }
  });
});
