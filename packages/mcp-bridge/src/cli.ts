import type { Readable, Writable } from 'node:stream';
import {
  CredentialsFileStore,
  normalizeServerOrigin,
  resolveDefaultAuthFilePath,
  resolveLegacyDefaultAuthFilePath,
} from './credentials.ts';
import {
  DEFAULT_BRIDGE_CLIENT_ID,
  DEFAULT_BRIDGE_SCOPE,
  openBrowserUrl,
  resolveBridgeRequestedScope,
  scopeIncludesWrite,
} from './device-flow.ts';
import { RemoteMcpClient } from './remote-client.ts';
import { StdioMcpBridge } from './stdio-bridge.ts';
import { TokenManager } from './token-manager.ts';

export type BridgeCommand = 'serve' | 'login' | 'status' | 'logout' | 'help';

export interface ParsedBridgeCliArgs {
  readonly command: BridgeCommand;
  readonly url?: string;
  readonly clientName: string;
  readonly scope: string;
  readonly allowWrite: boolean;
  readonly authFile: string;
  readonly autoLogin: boolean;
  readonly noOpen: boolean;
  readonly json: boolean;
}

export interface RunCliIo {
  readonly env?: Record<string, string | undefined>;
  readonly stdin?: Readable;
  readonly stdout?: Writable;
  readonly stderr?: Writable;
  readonly fetchImpl?: typeof fetch;
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly nowMs?: () => number;
  readonly openBrowser?: (url: string) => boolean;
}

const VALID_COMMANDS = new Set<string>(['serve', 'login', 'status', 'logout']);

export function formatCliHelp(): string {
  return [
    'Usage: app-mcp-bridge [serve|login|status|logout] --url <origin> [options]',
    '       (legacy alias: bi-mcp-bridge)',
    '',
    'Commands:',
    '  serve   (default) Run stdio MCP JSON-RPC 2.0 bridge forwarding to POST <origin>/mcp',
    '  login   Perform RFC 8628 Device Flow login and store credentials locally (0600)',
    '  status  Display stored login status, expiry, and remote /mcp reachability',
    '  logout  Revoke remote MCP session and remove local credentials for this origin',
    '',
    'Options:',
    '  --url <origin>         Target MCP server origin (env: APP_MCP_ORIGIN, fallback: BI_MCP_URL)',
    '  --client-name <name>   OAuth client_id (env: APP_MCP_CLIENT_ID, fallback: BI_MCP_CLIENT_NAME, default: app-mcp-cli)',
    '  --scope <scope>        MCP OAuth scope (env: APP_MCP_SCOPE, fallback: BI_MCP_SCOPE, default: "mcp:read offline_access")',
    '  --allow-write          Opt-in to request "mcp:write" scope alongside read scope (env: APP_MCP_ALLOW_WRITE=true, fallback: BI_MCP_ALLOW_WRITE)',
    '  --auth-file <path>     Credentials file path (env: APP_MCP_CREDENTIALS_PATH, fallback: BI_MCP_AUTH_FILE)',
    '  --auto-login           In serve mode, initiate Device Flow automatically when unauthenticated',
    '  --no-open              Do not attempt to open system browser during login',
    '  --json                 Emit machine-readable JSON for status/logout',
    '  -h, --help             Show this help message',
  ].join('\n');
}

export function parseBridgeCliArgs(
  argv: readonly string[],
  env: Record<string, string | undefined> = process.env,
): ParsedBridgeCliArgs {
  let index = 0;
  let command: BridgeCommand = 'serve';

  const first = argv[0];
  if (first === '-h' || first === '--help' || first === 'help') {
    return {
      command: 'help',
      clientName:
        env.APP_MCP_CLIENT_ID?.trim() ||
        env.APP_MCP_CLIENT_NAME?.trim() ||
        env.BI_MCP_CLIENT_NAME?.trim() ||
        DEFAULT_BRIDGE_CLIENT_ID,
      scope: DEFAULT_BRIDGE_SCOPE,
      allowWrite: false,
      authFile: resolveDefaultAuthFilePath(env),
      autoLogin: false,
      noOpen: false,
      json: false,
    };
  }
  if (first && !first.startsWith('-')) {
    if (!VALID_COMMANDS.has(first)) {
      throw new Error(`Unknown subcommand "${first}". Expected one of: serve, login, status, logout`);
    }
    command = first as BridgeCommand;
    index = 1;
  }

  let url =
    env.APP_MCP_ORIGIN?.trim() || env.APP_MCP_URL?.trim() || env.BI_MCP_URL?.trim() || undefined;
  let clientName =
    env.APP_MCP_CLIENT_ID?.trim() ||
    env.APP_MCP_CLIENT_NAME?.trim() ||
    env.BI_MCP_CLIENT_NAME?.trim() ||
    DEFAULT_BRIDGE_CLIENT_ID;
  let scope: string = env.APP_MCP_SCOPE?.trim() || env.BI_MCP_SCOPE?.trim() || DEFAULT_BRIDGE_SCOPE;
  const rawAllowWriteEnv = (env.APP_MCP_ALLOW_WRITE ?? env.BI_MCP_ALLOW_WRITE)?.trim().toLowerCase();
  let allowWrite = rawAllowWriteEnv === '1' || rawAllowWriteEnv === 'true';
  let authFile = resolveDefaultAuthFilePath(env);
  let autoLogin = false;
  let noOpen = false;
  let json = false;

  const readValue = (flag: string): string => {
    const val = argv[++index];
    if (!val || val.trim().length === 0 || val.startsWith('--')) {
      throw new Error(`Flag ${flag} requires a value`);
    }
    return val;
  };

  const readInlineValue = (flag: string, raw: string): string => {
    if (!raw || raw.trim().length === 0) {
      throw new Error(`Flag ${flag} requires a value`);
    }
    return raw;
  };

  for (; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (arg === '-h' || arg === '--help') {
      command = 'help';
      break;
    } else if (arg === '--url') {
      url = readValue('--url');
    } else if (arg.startsWith('--url=')) {
      url = readInlineValue('--url', arg.slice('--url='.length));
    } else if (arg === '--client-name' || arg === '--client-id') {
      clientName = readValue(arg);
    } else if (arg.startsWith('--client-name=')) {
      clientName = readInlineValue('--client-name', arg.slice('--client-name='.length));
    } else if (arg.startsWith('--client-id=')) {
      clientName = readInlineValue('--client-id', arg.slice('--client-id='.length));
    } else if (arg === '--scope') {
      scope = readValue('--scope');
    } else if (arg.startsWith('--scope=')) {
      scope = readInlineValue('--scope', arg.slice('--scope='.length));
    } else if (arg === '--allow-write' || arg === '--enable-write') {
      allowWrite = true;
    } else if (arg === '--auth-file') {
      authFile = readValue('--auth-file');
    } else if (arg.startsWith('--auth-file=')) {
      authFile = readInlineValue('--auth-file', arg.slice('--auth-file='.length));
    } else if (arg === '--auto-login') {
      autoLogin = true;
    } else if (arg === '--no-open') {
      noOpen = true;
    } else if (arg === '--json') {
      json = true;
    } else {
      throw new Error(`Unknown argument "${arg}"`);
    }
  }

  const resolvedScope = resolveBridgeRequestedScope({ scope, allowWrite });
  return {
    command,
    ...(url !== undefined ? { url } : {}),
    clientName: clientName.trim() || DEFAULT_BRIDGE_CLIENT_ID,
    scope: resolvedScope,
    allowWrite: scopeIncludesWrite(resolvedScope),
    authFile,
    autoLogin,
    noOpen,
    json,
  };
}

export async function runCli(argv: readonly string[], io?: RunCliIo): Promise<number> {
  const env = io?.env ?? process.env;
  const stdout = io?.stdout ?? process.stdout;
  const stderr = io?.stderr ?? process.stderr;
  const nowMs = io?.nowMs ?? (() => Date.now());
  const writeStderr = (line: string): void => {
    stderr.write(`${line}\n`);
  };

  let parsed: ParsedBridgeCliArgs;
  try {
    parsed = parseBridgeCliArgs(argv, env);
  } catch (err) {
    writeStderr(`Error: ${err instanceof Error ? err.message : String(err)}`);
    writeStderr('Run "app-mcp-bridge --help" for usage.');
    return 2;
  }

  if (parsed.command === 'help') {
    stdout.write(`${formatCliHelp()}\n`);
    return 0;
  }

  if (!parsed.url) {
    writeStderr(
      'Error: Missing required --url <origin> (or APP_MCP_ORIGIN / BI_MCP_URL environment variable).',
    );
    return 2;
  }

  let origin: string;
  try {
    origin = normalizeServerOrigin(parsed.url);
  } catch (err) {
    writeStderr(`Error: ${err instanceof Error ? err.message : String(err)}`);
    return 2;
  }

  const hasExplicitAuthFile =
    argv.some((arg) => arg === '--auth-file' || arg.startsWith('--auth-file=')) ||
    Boolean(
      env.APP_MCP_CREDENTIALS_PATH?.trim() ||
        env.APP_MCP_AUTH_FILE?.trim() ||
        env.BI_MCP_AUTH_FILE?.trim(),
    );
  const store = new CredentialsFileStore(
    parsed.authFile,
    hasExplicitAuthFile ? undefined : { fallbackFilePaths: [resolveLegacyDefaultAuthFilePath()] },
  );
  const tokenManager = new TokenManager({
    origin,
    store,
    clientId: parsed.clientName,
    scope: parsed.scope,
    fetchImpl: io?.fetchImpl,
    sleep: io?.sleep,
    nowMs,
    openBrowser: io?.openBrowser ?? openBrowserUrl,
    log: writeStderr,
  });
  const remoteClient = new RemoteMcpClient({
    origin,
    tokenManager,
    fetchImpl: io?.fetchImpl,
  });

  if (parsed.command === 'login') {
    try {
      await tokenManager.login({ noOpen: parsed.noOpen });
      return 0;
    } catch (err) {
      writeStderr(`Login failed: ${err instanceof Error ? err.message : String(err)}`);
      return 1;
    }
  }

  if (parsed.command === 'status') {
    const probe = await remoteClient.probeStatus();
    const stored = await store.load(origin);
    const current = nowMs();
    const expiresAt = stored ? new Date(stored.expiresAtMs).toISOString() : null;
    const expiresInSeconds = stored
      ? Math.max(0, Math.floor((stored.expiresAtMs - current) / 1000))
      : null;

    const statusReport = {
      origin,
      authFile: store.filePath,
      loggedIn: stored !== null,
      clientId: stored?.clientId ?? null,
      scope: stored?.scope ?? null,
      writeEnabled: scopeIncludesWrite(stored?.scope),
      expiresAt,
      expiresInSeconds,
      expired: stored !== null ? stored.expiresAtMs <= current : null,
      remoteMcpReachable: probe.reachable,
      remoteMcpAuthenticated: probe.authenticated,
      remoteStatus: probe.status ?? null,
      ...(probe.code ? { remoteCode: probe.code } : {}),
      ...(probe.message ? { remoteMessage: probe.message } : {}),
    };

    if (parsed.json) {
      stdout.write(`${JSON.stringify(statusReport, null, 2)}\n`);
    } else {
      stdout.write(`Origin:         ${statusReport.origin}\n`);
      stdout.write(`Logged in:      ${statusReport.loggedIn ? 'yes' : 'no'}\n`);
      if (stored) {
        stdout.write(`Client ID:      ${stored.clientId}\n`);
        stdout.write(`Scope:          ${stored.scope}\n`);
        stdout.write(
          `Expires at:     ${expiresAt} (${statusReport.expired ? 'expired' : `${expiresInSeconds}s remaining`})\n`,
        );
      }
      stdout.write(`Remote /mcp:    ${probe.reachable ? 'reachable' : 'unreachable'}\n`);
      stdout.write(`Remote auth:    ${probe.authenticated ? 'valid' : `unauthenticated (${probe.code ?? probe.message ?? 'unknown'})`}\n`);
    }
    return probe.reachable && probe.authenticated ? 0 : 1;
  }

  if (parsed.command === 'logout') {
    const result = await tokenManager.logout();
    if (parsed.json) {
      stdout.write(
        `${JSON.stringify({ origin, ...result }, null, 2)}\n`,
      );
    } else if (!result.hadLocalCredentials) {
      writeStderr(`No stored credentials found for ${origin}.`);
    } else {
      writeStderr(
        result.remoteRevoked
          ? `Revoked remote MCP session and cleared local credentials for ${origin}.`
          : `Cleared local credentials for ${origin}.${result.remoteError ? ` (Remote revoke warning: ${result.remoteError})` : ''}`,
      );
    }
    return 0;
  }

  const bridge = new StdioMcpBridge({
    origin,
    client: remoteClient,
    tokenManager,
    autoLogin: parsed.autoLogin,
    noOpen: parsed.noOpen,
    input: io?.stdin ?? process.stdin,
    output: stdout,
    log: writeStderr,
  });
  await bridge.run();
  return 0;
}
