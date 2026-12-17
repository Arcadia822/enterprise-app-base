import type { IncomingMessage, ServerResponse } from 'node:http';
import type { DomainMcpToolDef, McpToolTier } from '@local-bi/contracts';

export const MCP_PROTOCOL_VERSION = '2025-03-26' as const;
export const MCP_SUPPORTED_PROTOCOL_VERSIONS = [
  '2025-03-26',
  '2024-11-05',
] as const;

export const DEFAULT_MCP_SERVER_NAME = 'local-bi-mcp' as const;
export const DEFAULT_MCP_SERVER_VERSION = '1.0.0' as const;

export const MCP_DEVICE_DISCOVERY = Object.freeze({
  device_authorization_endpoint: '/api/auth/device/code',
  token_endpoint: '/api/auth/device/token',
  verification_uri: '/device',
} as const);

export interface McpServerInfo {
  readonly name: string;
  readonly version: string;
}

export interface McpStreamableHttpUnauthorizedPayload {
  readonly ok: false;
  readonly code: 'AUTH_REQUIRED' | 'SESSION_REVOKED';
  readonly error: 'unauthorized';
  readonly message: string;
  readonly device_authorization_endpoint: '/api/auth/device/code';
  readonly token_endpoint: '/api/auth/device/token';
  readonly verification_uri: '/device';
}

export interface JsonRpcRequestObject {
  readonly jsonrpc: '2.0';
  readonly id?: string | number | null;
  readonly method: string;
  readonly params?: unknown;
}

export interface JsonRpcSuccessResponse {
  readonly jsonrpc: '2.0';
  readonly id: string | number | null;
  readonly result: unknown;
}

export interface JsonRpcErrorObject {
  readonly code: number;
  readonly message: string;
  readonly data?: unknown;
}

export interface JsonRpcErrorResponse {
  readonly jsonrpc: '2.0';
  readonly id: string | number | null;
  readonly error: JsonRpcErrorObject;
}

export const JSON_RPC_ERROR_CODES = {
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
} as const;

export interface McpToolProtocolDescriptor {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
  readonly annotations: {
    readonly readOnlyHint: boolean;
    readonly destructiveHint: boolean;
    readonly idempotentHint: boolean;
    readonly openWorldHint: false;
  };
  readonly _meta: {
    readonly tier: McpToolTier;
    readonly requiredScope?: 'mcp:read' | 'mcp:write';
  };
}

export interface McpToolCallProtocolResult {
  readonly content: readonly [{ readonly type: 'text'; readonly text: string }];
  readonly structuredContent: unknown;
  readonly isError: boolean;
}

export function resolveMcpServerInfo(input?: {
  readonly configuredName?: string;
  readonly configuredVersion?: string;
  readonly domainServerInfo?: { readonly name?: string; readonly version?: string };
}): McpServerInfo {
  const name =
    input?.configuredName?.trim() ||
    input?.domainServerInfo?.name?.trim() ||
    DEFAULT_MCP_SERVER_NAME;
  const version =
    input?.configuredVersion?.trim() ||
    input?.domainServerInfo?.version?.trim() ||
    DEFAULT_MCP_SERVER_VERSION;
  return { name, version };
}

export function negotiateMcpProtocolVersion(requested: unknown): string {
  if (
    typeof requested === 'string' &&
    (MCP_SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(requested)
  ) {
    return requested;
  }
  return MCP_PROTOCOL_VERSION;
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function normalizeMcpToolInputSchema(
  schema?: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> {
  if (!schema || !isPlainObject(schema)) {
    return {
      type: 'object',
      properties: {},
      additionalProperties: false,
    };
  }
  if (schema.type === 'object') {
    return {
      ...schema,
      properties: isPlainObject(schema.properties) ? schema.properties : {},
    };
  }
  return {
    type: 'object',
    properties: {},
    ...schema,
  };
}

export function toMcpToolProtocolDescriptor(
  tool: Pick<
    DomainMcpToolDef,
    'name' | 'description' | 'inputSchema' | 'tier' | 'readOnly' | 'destructiveHint' | 'idempotentHint'
  >,
): McpToolProtocolDescriptor {
  const isReadOnly = tool.readOnly !== false;
  return {
    name: tool.name,
    description: tool.description,
    inputSchema: normalizeMcpToolInputSchema(tool.inputSchema),
    annotations: {
      readOnlyHint: isReadOnly,
      destructiveHint: isReadOnly ? false : (tool.destructiveHint ?? true),
      idempotentHint: isReadOnly ? true : (tool.idempotentHint ?? false),
      openWorldHint: false,
    },
    _meta: {
      tier: tool.tier ?? 'domain',
      requiredScope: isReadOnly ? 'mcp:read' : 'mcp:write',
    },
  };
}

export function buildMcpToolCallProtocolResult(
  payload: unknown,
  isError: boolean,
): McpToolCallProtocolResult {
  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify(payload),
      },
    ],
    structuredContent: payload,
    isError,
  };
}

export function buildJsonRpcSuccess(
  id: string | number | null,
  result: unknown,
): JsonRpcSuccessResponse {
  return {
    jsonrpc: '2.0',
    id,
    result,
  };
}

export function buildJsonRpcError(
  id: string | number | null,
  code: number,
  message: string,
  data?: unknown,
): JsonRpcErrorResponse {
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

export type ParseJsonRpcRequestResult =
  | { readonly ok: true; readonly request: JsonRpcRequestObject; readonly isNotification: boolean }
  | { readonly ok: false; readonly response: JsonRpcErrorResponse };

export function parseJsonRpcRequest(parsed: unknown): ParseJsonRpcRequestResult {
  if (!isPlainObject(parsed)) {
    return {
      ok: false,
      response: buildJsonRpcError(
        null,
        JSON_RPC_ERROR_CODES.INVALID_REQUEST,
        'Invalid JSON-RPC 2.0 request object',
      ),
    };
  }
  const hasId = Object.hasOwn(parsed, 'id') && parsed.id !== undefined;
  const rawId = parsed.id;
  if (
    hasId &&
    rawId !== null &&
    typeof rawId !== 'string' &&
    (typeof rawId !== 'number' || !Number.isFinite(rawId))
  ) {
    return {
      ok: false,
      response: buildJsonRpcError(
        null,
        JSON_RPC_ERROR_CODES.INVALID_REQUEST,
        'JSON-RPC request id must be a string, finite number, or null',
      ),
    };
  }
  const responseId: string | number | null = hasId ? (rawId as string | number | null) : null;
  if (parsed.jsonrpc !== '2.0') {
    return {
      ok: false,
      response: buildJsonRpcError(
        responseId,
        JSON_RPC_ERROR_CODES.INVALID_REQUEST,
        'Invalid jsonrpc version; expected "2.0"',
      ),
    };
  }
  if (typeof parsed.method !== 'string' || parsed.method.trim().length === 0) {
    return {
      ok: false,
      response: buildJsonRpcError(
        responseId,
        JSON_RPC_ERROR_CODES.INVALID_REQUEST,
        'JSON-RPC method must be a non-empty string',
      ),
    };
  }

  return {
    ok: true,
    isNotification: !hasId,
    request: {
      jsonrpc: '2.0',
      ...(hasId ? { id: responseId } : {}),
      method: parsed.method,
      ...(Object.hasOwn(parsed, 'params') ? { params: parsed.params } : {}),
    },
  };
}

export function buildMcpUnauthorizedHeaders(input: {
  readonly hasAuthorizationHeader: boolean;
  readonly errorDescription?: string;
  readonly corsHeaders?: Record<string, string>;
}): Record<string, string> {
  const sanitizedDesc = (input.errorDescription ?? '')
    .replace(/[\r\n"\\]/g, ' ')
    .trim();
  const wwwAuthenticate = input.hasAuthorizationHeader
    ? sanitizedDesc
      ? `Bearer realm="bi-mcp", error="invalid_token", error_description="${sanitizedDesc}"`
      : 'Bearer realm="bi-mcp", error="invalid_token"'
    : 'Bearer realm="bi-mcp"';

  return {
    ...(input.corsHeaders ?? {}),
    'www-authenticate': wwwAuthenticate,
    'mcp-protocol-version': MCP_PROTOCOL_VERSION,
  };
}

export function buildMcpUnauthorizedPayload(input: {
  readonly code: 'AUTH_REQUIRED' | 'SESSION_REVOKED';
  readonly message: string;
}): McpStreamableHttpUnauthorizedPayload {
  return {
    ok: false,
    code: input.code,
    error: 'unauthorized',
    message: input.message,
    ...MCP_DEVICE_DISCOVERY,
  };
}

export type ResolveMcpCorsResult =
  | { readonly ok: true; readonly headers: Record<string, string> }
  | { readonly ok: false; readonly reason: string };

export function resolveMcpCorsHeaders(
  req: IncomingMessage,
  allowedOrigins: readonly string[],
  cookieSecure: boolean,
): ResolveMcpCorsResult {
  const rawOrigin = req.headers.origin;
  if (rawOrigin === undefined) {
    return { ok: true, headers: {} };
  }
  if (Array.isArray(rawOrigin) || typeof rawOrigin !== 'string') {
    return { ok: false, reason: 'invalid_origin_header' };
  }
  const trimmed = rawOrigin.trim();
  if (!trimmed || trimmed === 'null') {
    return { ok: false, reason: 'opaque_origin_rejected' };
  }
  let parsedOrigin: string;
  try {
    parsedOrigin = new URL(trimmed).origin;
  } catch {
    return { ok: false, reason: 'invalid_origin_header' };
  }

  let allowed = allowedOrigins.includes(parsedOrigin);
  if (!allowed) {
    const rawHost = req.headers.host;
    const host = typeof rawHost === 'string' ? rawHost.trim() : '';
    if (host && !/[\s/\\]/.test(host)) {
      allowed = cookieSecure
        ? parsedOrigin === `https://${host}`
        : parsedOrigin === `http://${host}` || parsedOrigin === `https://${host}`;
    }
  }
  if (!allowed) {
    return { ok: false, reason: 'origin_not_allowed' };
  }

  return {
    ok: true,
    headers: {
      'access-control-allow-origin': parsedOrigin,
      vary: 'Origin',
      'access-control-allow-methods': 'POST, GET, DELETE, OPTIONS',
      'access-control-allow-headers':
        'Content-Type, Authorization, Accept, MCP-Protocol-Version, Mcp-Session-Id',
      'access-control-expose-headers': 'WWW-Authenticate, MCP-Protocol-Version',
    },
  };
}

export function sendMcpNoContent(
  res: ServerResponse,
  statusCode: 202 | 204,
  extraHeaders?: Record<string, string>,
): void {
  res.writeHead(statusCode, {
    'cache-control': 'no-store',
    'mcp-protocol-version': MCP_PROTOCOL_VERSION,
    ...(extraHeaders ?? {}),
  });
  res.end();
}

export const MAX_MCP_JSONRPC_BODY_BYTES = 256 * 1024;

export type ReadJsonRpcBodyResult =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly reason: 'too_large' | 'parse_error' };

export async function readJsonRpcBody(
  req: IncomingMessage,
  maxBytes: number = MAX_MCP_JSONRPC_BODY_BYTES,
): Promise<ReadJsonRpcBodyResult> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  let overflow = false;
  for await (const chunk of req) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
    totalBytes += buf.length;
    if (totalBytes > maxBytes) {
      overflow = true;
      continue;
    }
    chunks.push(buf);
  }
  if (overflow) {
    return { ok: false, reason: 'too_large' };
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) {
    return { ok: false, reason: 'parse_error' };
  }
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false, reason: 'parse_error' };
  }
}
