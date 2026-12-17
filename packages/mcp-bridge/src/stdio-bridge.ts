import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import { DeviceFlowError, scopeIncludesWrite } from './device-flow.ts';
import {
  BRIDGE_MCP_PROTOCOL_VERSION,
  type DiscoveredDeviceAuth,
  type RemoteMcpCallResult,
  type RemoteMcpClient,
} from './remote-client.ts';
import type { TokenManager } from './token-manager.ts';

export const BRIDGE_LOCAL_SERVER_INFO = Object.freeze({
  name: 'local-bi-mcp-bridge',
  version: '0.1.0',
} as const);

export interface StdioMcpBridgeOptions {
  readonly origin: string;
  readonly client: RemoteMcpClient;
  readonly tokenManager: TokenManager;
  readonly autoLogin?: boolean;
  readonly noOpen?: boolean;
  readonly input?: Readable;
  readonly output?: Writable;
  readonly log?: (line: string) => void;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function buildLoginInstructionsMessage(
  origin: string,
  discovery?: DiscoveredDeviceAuth,
  options?: { readonly allowWrite?: boolean },
): string {
  const loginCmd = `bi-mcp-bridge login --url ${origin}${options?.allowWrite ? ' --allow-write' : ''}`;
  const verifyPath = discovery?.verificationUri || '/device';
  const verifyUrl = verifyPath.startsWith('http')
    ? verifyPath
    : `${origin}${verifyPath.startsWith('/') ? verifyPath : `/${verifyPath}`}`;

  return [
    `Authentication required for ${origin}. Run \`${loginCmd}\` in your terminal to complete RFC 8628 device authorization (verify at ${verifyUrl}), or restart the bridge with \`--auto-login\`.`,
    `需要登录认证才能访问 ${origin}。请在终端运行 \`${loginCmd}\` 完成设备授权（确认页：${verifyUrl}），或使用 \`--auto-login\` 参数启动桥接器。`,
  ].join('\n');
}

function buildJsonRpcError(
  id: string | number | null,
  code: number,
  message: string,
  data?: unknown,
): Record<string, unknown> {
  return {
    jsonrpc: '2.0',
    id,
    error: {
      code,
      message,
      ...(data !== undefined ? { data } : {}),
    },
  };
}

function buildJsonRpcSuccess(
  id: string | number | null,
  result: unknown,
): Record<string, unknown> {
  return {
    jsonrpc: '2.0',
    id,
    result,
  };
}

export class StdioMcpBridge {
  private readonly origin: string;
  private readonly client: RemoteMcpClient;
  private readonly tokenManager: TokenManager;
  private readonly autoLogin: boolean;
  private readonly noOpen: boolean;
  private readonly input: Readable;
  private readonly output: Writable;
  private readonly log: (line: string) => void;

  constructor(options: StdioMcpBridgeOptions) {
    this.origin = options.origin;
    this.client = options.client;
    this.tokenManager = options.tokenManager;
    this.autoLogin = options.autoLogin ?? false;
    this.noOpen = options.noOpen ?? false;
    this.input = options.input ?? process.stdin;
    this.output = options.output ?? process.stdout;
    this.log =
      options.log ??
      ((line: string) => {
        process.stderr.write(`${line}\n`);
      });
  }

  private writeProtocolMessage(payload: Record<string, unknown>): void {
    this.output.write(`${JSON.stringify(payload)}\n`);
  }

  async handleJsonRpcMessage(parsed: unknown): Promise<Record<string, unknown> | null> {
    if (!isPlainObject(parsed)) {
      return buildJsonRpcError(null, -32600, 'Invalid JSON-RPC 2.0 request');
    }
    const hasId = Object.hasOwn(parsed, 'id') && parsed.id !== undefined;
    const responseId = hasId
      ? (parsed.id as string | number | null)
      : null;

    if (parsed.jsonrpc !== '2.0' || typeof parsed.method !== 'string' || !parsed.method.trim()) {
      return hasId
        ? buildJsonRpcError(responseId, -32600, 'Invalid JSON-RPC 2.0 request')
        : null;
    }

    const method = parsed.method;
    const isNotification = !hasId;

    const skipDiscovery =
      isNotification || method === 'initialize' || method === 'ping';

    let outcome: RemoteMcpCallResult;
    try {
      outcome = await this.client.send(parsed, { skipDiscovery });
    } catch (err) {
      if (isNotification) {
        return null;
      }
      const message = err instanceof Error ? err.message : String(err);
      return buildJsonRpcError(responseId, -32603, `Remote MCP request failed: ${message}`);
    }

    if (outcome.kind === 'accepted') {
      return null;
    }
    if (outcome.kind === 'response') {
      return isNotification ? null : this.enrichWriteScopeHintOnResponse(outcome.payload);
    }

    if (outcome.kind === 'unauthorized') {
      if (isNotification) {
        return null;
      }
      if (method === 'initialize') {
        const requestedVersion =
          isPlainObject(parsed.params) && typeof parsed.params.protocolVersion === 'string'
            ? parsed.params.protocolVersion
            : BRIDGE_MCP_PROTOCOL_VERSION;
        const protocolVersion =
          requestedVersion === '2024-11-05' || requestedVersion === '2025-03-26'
            ? requestedVersion
            : BRIDGE_MCP_PROTOCOL_VERSION;
        return buildJsonRpcSuccess(responseId, {
          protocolVersion,
          capabilities: { tools: {} },
          serverInfo: BRIDGE_LOCAL_SERVER_INFO,
        });
      }
      if (method === 'ping') {
        return buildJsonRpcSuccess(responseId, {});
      }

      if (this.autoLogin) {
        try {
          await this.tokenManager.login({
            noOpen: this.noOpen,
            endpoints: {
              ...(outcome.discovery.deviceAuthorizationEndpoint
                ? { deviceAuthorizationEndpoint: outcome.discovery.deviceAuthorizationEndpoint }
                : {}),
              ...(outcome.discovery.tokenEndpoint
                ? { tokenEndpoint: outcome.discovery.tokenEndpoint }
                : {}),
            },
          });
          const retried = await this.client.send(parsed);
          if (retried.kind === 'response') {
            return this.enrichWriteScopeHintOnResponse(retried.payload);
          }
          if (retried.kind === 'accepted') {
            return null;
          }
          if (retried.kind === 'forbidden') {
            return this.formatForbiddenResponse(method, responseId, retried.code, retried.message);
          }
          if (retried.kind === 'http_error') {
            return buildJsonRpcError(responseId, -32603, retried.message);
          }
        } catch (err) {
          const detail = err instanceof Error ? err.message : String(err);
          const errCode = err instanceof DeviceFlowError ? err.code : 'login_failed';
          return this.formatLoginErrorResponse(method, responseId, errCode, detail);
        }
      }

      const allowWrite = scopeIncludesWrite(this.tokenManager.scope);
      const loginCommand = `bi-mcp-bridge login --url ${this.origin}${allowWrite ? ' --allow-write' : ''}`;
      const instructions = buildLoginInstructionsMessage(this.origin, outcome.discovery, {
        allowWrite,
      });
      if (method === 'tools/call') {
        return buildJsonRpcSuccess(responseId, {
          content: [{ type: 'text', text: instructions }],
          structuredContent: {
            ok: false,
            code: 'AUTH_REQUIRED',
            loginCommand,
            verificationUri: outcome.discovery.verificationUri ?? '/device',
          },
          isError: true,
        });
      }
      return buildJsonRpcError(responseId, -32001, instructions, {
        code: 'AUTH_REQUIRED',
        loginCommand,
        discovery: outcome.discovery,
      });
    }

    if (outcome.kind === 'forbidden') {
      if (isNotification) {
        return null;
      }
      return this.formatForbiddenResponse(method, responseId, outcome.code, outcome.message);
    }

    if (isNotification) {
      return null;
    }
    return buildJsonRpcError(responseId, -32603, outcome.message, {
      status: outcome.status,
    });
  }

  private buildWriteScopeHint(): string {
    return ` Re-authenticate with \`bi-mcp-bridge login --url ${this.origin} --allow-write\` to grant the opt-in "mcp:write" scope.`;
  }

  private enrichWriteScopeHintOnResponse(
    payload: Record<string, unknown>,
  ): Record<string, unknown> {
    const hint = this.buildWriteScopeHint();
    if (isPlainObject(payload.result)) {
      const result = payload.result;
      const structured = isPlainObject(result.structuredContent)
        ? result.structuredContent
        : null;
      if (result.isError === true && structured?.code === 'MCP_WRITE_SCOPE_REQUIRED') {
        const baseMessage =
          typeof structured.message === 'string'
            ? structured.message
            : 'Write MCP tool requires the "mcp:write" scope.';
        const enrichedMessage = baseMessage.includes('--allow-write')
          ? baseMessage
          : `${baseMessage}${hint}`;
        const nextStructured = {
          ...structured,
          message: enrichedMessage,
        };
        const rawContent = Array.isArray(result.content) ? result.content : [];
        let updatedText = false;
        const nextContent = rawContent.map((item) => {
          if (!updatedText && isPlainObject(item) && item.type === 'text' && typeof item.text === 'string') {
            updatedText = true;
            if (item.text.includes('--allow-write')) {
              return item;
            }
            try {
              const parsedText = JSON.parse(item.text) as unknown;
              if (isPlainObject(parsedText)) {
                return {
                  ...item,
                  text: JSON.stringify({ ...parsedText, message: enrichedMessage }),
                };
              }
            } catch {
              // Plain-text error body; append hint directly
            }
            return {
              ...item,
              text: `${item.text}${hint}`,
            };
          }
          return item;
        });
        if (!updatedText) {
          nextContent.push({
            type: 'text',
            text: JSON.stringify({
              ok: false,
              code: 'MCP_WRITE_SCOPE_REQUIRED',
              message: enrichedMessage,
            }),
          });
        }
        return {
          ...payload,
          result: {
            ...result,
            content: nextContent,
            structuredContent: nextStructured,
          },
        };
      }
    }

    if (isPlainObject(payload.error) && isPlainObject(payload.error.data)) {
      if (payload.error.data.code === 'MCP_WRITE_SCOPE_REQUIRED') {
        const baseMsg = typeof payload.error.message === 'string' ? payload.error.message : '';
        if (!baseMsg.includes('--allow-write')) {
          return {
            ...payload,
            error: {
              ...payload.error,
              message: `${baseMsg}${hint}`,
            },
          };
        }
      }
    }

    return payload;
  }

  private formatForbiddenResponse(
    method: string,
    id: string | number | null,
    code: string,
    message: string,
  ): Record<string, unknown> {
    const extraHint = code === 'MCP_WRITE_SCOPE_REQUIRED' ? this.buildWriteScopeHint() : '';
    const fullMessage = `${message}${extraHint}`;
    if (method === 'tools/call') {
      return buildJsonRpcSuccess(id, {
        content: [{ type: 'text', text: JSON.stringify({ ok: false, code, message: fullMessage }) }],
        structuredContent: { ok: false, code, message: fullMessage },
        isError: true,
      });
    }
    return buildJsonRpcError(id, -32003, fullMessage, { code });
  }

  private formatLoginErrorResponse(
    method: string,
    id: string | number | null,
    code: string,
    message: string,
  ): Record<string, unknown> {
    const text = `Device authorization failed (${code}): ${message}\n设备授权未完成（${code}）：${message}`;
    if (method === 'tools/call') {
      return buildJsonRpcSuccess(id, {
        content: [{ type: 'text', text }],
        structuredContent: { ok: false, code, message },
        isError: true,
      });
    }
    return buildJsonRpcError(id, -32001, text, { code });
  }

  async run(): Promise<void> {
    const rl = createInterface({
      input: this.input,
      crlfDelay: Infinity,
    });

    const pending = new Set<Promise<void>>();

    const processLine = (rawLine: string): void => {
      const trimmed = rawLine.trim();
      if (!trimmed) {
        return;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        this.writeProtocolMessage(buildJsonRpcError(null, -32700, 'Parse error'));
        return;
      }

      const task = this.handleJsonRpcMessage(parsed)
        .then((reply) => {
          if (reply !== null) {
            this.writeProtocolMessage(reply);
          }
        })
        .catch((err) => {
          const message = err instanceof Error ? err.message : String(err);
          this.log(`bi-mcp-bridge unhandled message error: ${message}`);
          if (isPlainObject(parsed) && Object.hasOwn(parsed, 'id') && parsed.id !== undefined) {
            this.writeProtocolMessage(
              buildJsonRpcError(parsed.id as string | number | null, -32603, 'Internal bridge error'),
            );
          }
        })
        .finally(() => {
          pending.delete(task);
        });
      pending.add(task);
    };

    await new Promise<void>((resolvePromise, rejectPromise) => {
      rl.on('line', processLine);
      rl.on('close', () => resolvePromise());
      rl.on('error', (err) => rejectPromise(err));
    });

    await Promise.allSettled(Array.from(pending));
  }
}
