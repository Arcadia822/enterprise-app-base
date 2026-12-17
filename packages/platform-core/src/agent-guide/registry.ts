import {
  isValidAgentGuideDocFilename,
  type AgentGuideDocumentEntry,
  type AgentGuideRenderContext,
  type ApiDomainExtension,
} from '@local-bi/contracts';
import { MCP_DEVICE_DISCOVERY, type McpServerInfo } from '../mcp/streamable-http.ts';
import { renderMcpAgentGuide } from './mcp-guide.ts';

const AGENT_GUIDE_PREFIX = '/agent-guide/';
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;
const DEFAULT_GUIDE_CLIENT_ID = 'bi-mcp-cli';
const DEFAULT_GUIDE_SCOPE = 'mcp:read offline_access';

export const BUILTIN_MCP_GUIDE_FILENAME = 'mcp.md';

export function parseAgentGuideDocFilename(rawUrl: string): string | null {
  if (typeof rawUrl !== 'string' || rawUrl.length === 0) {
    return null;
  }
  const qIndex = rawUrl.indexOf('?');
  const hashIndex = rawUrl.indexOf('#');
  const cutIndex =
    qIndex >= 0 && hashIndex >= 0
      ? Math.min(qIndex, hashIndex)
      : qIndex >= 0
        ? qIndex
        : hashIndex;
  const rawPath = cutIndex >= 0 ? rawUrl.slice(0, cutIndex) : rawUrl;
  if (!rawPath.startsWith(AGENT_GUIDE_PREFIX)) {
    return null;
  }
  const rawDoc = rawPath.slice(AGENT_GUIDE_PREFIX.length);
  // Inspect the raw segment before URL normalization so encoded traversal/slashes cannot slip through.
  if (
    rawDoc.length === 0 ||
    rawDoc.includes('/') ||
    rawDoc.includes('\\') ||
    rawDoc.includes('%') ||
    CONTROL_CHARS_RE.test(rawDoc) ||
    !isValidAgentGuideDocFilename(rawDoc)
  ) {
    return null;
  }
  return rawDoc;
}

export interface AgentGuideRegistry {
  readonly listFilenames: () => readonly string[];
  readonly has: (filename: string) => boolean;
  readonly render: (filename: string, origin: string) => string | null;
}

export interface CreateAgentGuideRegistryInput {
  readonly domainExtension: ApiDomainExtension;
  readonly mcpServerInfo: McpServerInfo;
  readonly defaultClientId?: string;
  readonly defaultScope?: string;
}

function resolveAppName(
  domainExtension: ApiDomainExtension,
  mcpServerInfo: McpServerInfo,
): string {
  const fromGuide = domainExtension.agentGuide?.appName?.trim();
  if (fromGuide) {
    return fromGuide;
  }
  const fromMcp = mcpServerInfo.name.trim();
  if (fromMcp) {
    return fromMcp;
  }
  return domainExtension.domainId;
}

export function createAgentGuideRegistry(
  input: CreateAgentGuideRegistryInput,
): AgentGuideRegistry {
  const { domainExtension, mcpServerInfo } = input;
  const appName = resolveAppName(domainExtension, mcpServerInfo);
  const defaultClientId = input.defaultClientId?.trim() || DEFAULT_GUIDE_CLIENT_ID;
  const defaultScope = input.defaultScope?.trim() || DEFAULT_GUIDE_SCOPE;
  const mcpGuideNotes = domainExtension.agentGuide?.mcpGuideNotes;

  const docsByFilename = new Map<string, AgentGuideDocumentEntry>();
  docsByFilename.set(BUILTIN_MCP_GUIDE_FILENAME, {
    filename: BUILTIN_MCP_GUIDE_FILENAME,
    title: `${appName} MCP Agent Guide`,
    render: (ctx) => renderMcpAgentGuide(ctx, mcpGuideNotes),
  });

  const seenCustomFilenames = new Set<string>();
  for (const doc of domainExtension.agentGuide?.docs ?? []) {
    if (!isValidAgentGuideDocFilename(doc.filename)) {
      throw new Error(
        `Invalid agent-guide document filename "${doc.filename}": expected ^[a-z0-9][a-z0-9._-]*\\.md$ without ".."`,
      );
    }
    if (seenCustomFilenames.has(doc.filename)) {
      throw new Error(`Duplicate agent-guide document filename "${doc.filename}"`);
    }
    seenCustomFilenames.add(doc.filename);
    docsByFilename.set(doc.filename, doc);
  }

  return {
    listFilenames() {
      return Array.from(docsByFilename.keys()).sort();
    },
    has(filename: string) {
      return isValidAgentGuideDocFilename(filename) && docsByFilename.has(filename);
    },
    render(filename: string, origin: string) {
      if (!isValidAgentGuideDocFilename(filename)) {
        return null;
      }
      const entry = docsByFilename.get(filename);
      if (!entry) {
        return null;
      }
      const normalizedOrigin = origin.replace(/\/+$/, '');
      const ctx: AgentGuideRenderContext = {
        origin: normalizedOrigin,
        appName,
        domainId: domainExtension.domainId,
        serverVersion: mcpServerInfo.version,
        mcpEndpoint: `${normalizedOrigin}/mcp`,
        deviceAuthorizationEndpoint: `${normalizedOrigin}${MCP_DEVICE_DISCOVERY.device_authorization_endpoint}`,
        tokenEndpoint: `${normalizedOrigin}${MCP_DEVICE_DISCOVERY.token_endpoint}`,
        revokeEndpoint: `${normalizedOrigin}/api/auth/device/revoke`,
        verificationUri: `${normalizedOrigin}${MCP_DEVICE_DISCOVERY.verification_uri}`,
        defaultClientId,
        defaultScope,
      };
      return entry.render(ctx);
    },
  };
}
