import type { IncomingMessage, ServerResponse } from 'node:http';
import type {
  DomainMcpToolDef,
  SecurityEpochState,
} from '@local-bi/contracts';
import {
  createAgentGuideRegistry,
  type AgentGuideRegistry,
} from '../../agent-guide/index.ts';
import type { AuthRuntimeConfig } from '../../auth/config.ts';
import { verifyMcpJwt } from '../../auth/jwt.ts';
import { authenticateMcpRequest } from '../../auth/middleware.ts';
import type { PlatformSession, SessionStore } from '../../auth/session-store.ts';
import type {
  ControlPlaneSessionStoreBridge,
  ControlPlaneStore,
} from '../../control-plane/index.ts';
import {
  buildMcpUnauthorizedHeaders,
  buildMcpUnauthorizedPayload,
  createMcpToolRegistry,
  MCP_PROTOCOL_VERSION,
  resolveMcpServerInfo,
  type McpServerInfo,
  type McpToolRegistry,
} from '../../mcp/index.ts';
import {
  sendAuthFailure,
  sendError,
  sendJson,
} from '../http-helpers.ts';
import type {
  ApiDomainExtensionWithBackendSpi,
  PlatformMcpOptions,
} from '../types.ts';

export interface McpAuthenticatedContext {
  readonly session: PlatformSession;
  readonly epochState: SecurityEpochState;
  readonly scope: string;
  readonly clientId: string;
  readonly dcid: string;
}

export interface McpClientMetadata {
  readonly clientId: string;
  readonly scope: string;
}

export interface CreateMcpRuntimeContext {
  readonly domainExtension: ApiDomainExtensionWithBackendSpi;
  readonly authConfig: AuthRuntimeConfig;
  readonly mcpOptions?: PlatformMcpOptions;
  readonly aiEnabled: boolean;
  readonly nowMs: () => number;
  readonly controlPlaneStore: ControlPlaneStore;
  readonly sessionStore: SessionStore;
  readonly sessionBridge: ControlPlaneSessionStoreBridge | null;
  readonly syncControlPlaneEpoch: () => Promise<SecurityEpochState>;
  readonly enforceLoginAllowlistForSession: (
    res: ServerResponse,
    session: PlatformSession,
    extraHeaders?: Record<string, string | string[]>,
  ) => Promise<boolean>;
}

export interface McpRuntime {
  readonly domainMcpTools: readonly DomainMcpToolDef[];
  readonly mcpRegistry: McpToolRegistry;
  readonly mcpServerInfo: McpServerInfo;
  readonly defaultAgentGuideClientId: string;
  readonly agentGuideRegistry: AgentGuideRegistry;
  ensureMcpRuntimeAvailable(
    res: ServerResponse,
    epochState: SecurityEpochState,
    includeOAuthAccessDenied?: boolean,
  ): boolean;
  requireMcpAuth(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<McpAuthenticatedContext | null>;
  requireMcpStreamableHttpAuth(
    req: IncomingMessage,
    res: ServerResponse,
    corsHeaders: Record<string, string>,
  ): Promise<McpAuthenticatedContext | null>;
  parseMcpClientMetadata(rawAccessTokenField: string): McpClientMetadata | null;
}

export function parseMcpClientMetadata(rawAccessTokenField: string): McpClientMetadata | null {
  try {
    const parsed: unknown = JSON.parse(rawAccessTokenField);
    if (
      parsed !== null &&
      typeof parsed === 'object' &&
      typeof (parsed as { clientId?: unknown }).clientId === 'string' &&
      typeof (parsed as { scope?: unknown }).scope === 'string'
    ) {
      return {
        clientId: (parsed as { clientId: string }).clientId,
        scope: (parsed as { scope: string }).scope,
      };
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * L5 MCP Runtime module: orchestrates `McpToolRegistry`, `AgentGuideRegistry`,
 * RFC 8628 / Streamable HTTP Bearer JWT authentication, cross-replica MCP session
 * hydration, kill-switch / feature-flag availability gates, and client metadata parsing.
 */
export function createMcpRuntime(ctx: CreateMcpRuntimeContext): McpRuntime {
  const {
    domainExtension,
    authConfig,
    mcpOptions,
    aiEnabled,
    nowMs,
    controlPlaneStore,
    sessionStore,
    sessionBridge,
    syncControlPlaneEpoch,
    enforceLoginAllowlistForSession,
  } = ctx;

  const domainMcpTools: readonly DomainMcpToolDef[] = domainExtension.mcpTools ?? [];
  const mcpRegistry = createMcpToolRegistry(domainExtension);
  const mcpServerInfo = resolveMcpServerInfo({
    configuredName: mcpOptions?.serverName,
    configuredVersion: mcpOptions?.serverVersion,
    domainServerInfo: domainExtension.mcpServerInfo,
  });
  const defaultAgentGuideClientId = authConfig.mcp.allowedClientIds.includes('bi-mcp-cli')
    ? 'bi-mcp-cli'
    : (authConfig.mcp.allowedClientIds[0] ?? 'bi-mcp-cli');
  const agentGuideRegistry = createAgentGuideRegistry({
    domainExtension,
    mcpServerInfo,
    defaultClientId: defaultAgentGuideClientId,
  });

  function ensureMcpRuntimeAvailable(
    res: ServerResponse,
    epochState: SecurityEpochState,
    includeOAuthAccessDenied = false,
  ): boolean {
    if (epochState.killSwitchActive) {
      if (includeOAuthAccessDenied) {
        sendJson(res, 403, {
          ok: false,
          code: 'KILL_SWITCH_ACTIVE',
          message: 'Emergency kill-switch is active',
          error: 'access_denied',
          error_description: 'Emergency kill-switch is active',
          action: 'PURGE_LOCAL_CACHE',
        });
      } else {
        sendError(
          res,
          403,
          'KILL_SWITCH_ACTIVE',
          'Emergency kill-switch is active',
          'PURGE_LOCAL_CACHE',
        );
      }
      return false;
    }
    if (!aiEnabled || !epochState.mcpEnabled) {
      if (includeOAuthAccessDenied) {
        sendJson(res, 403, {
          ok: false,
          code: 'MCP_DISABLED',
          message: 'MCP access is disabled',
          error: 'access_denied',
          error_description: 'MCP access is disabled',
        });
      } else {
        sendError(res, 403, 'MCP_DISABLED', 'MCP access is disabled');
      }
      return false;
    }
    return true;
  }

  async function requireMcpAuth(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<McpAuthenticatedContext | null> {
    let epochState = await syncControlPlaneEpoch();
    let auth = authenticateMcpRequest(req, {
      sessionStore,
      sessionSecret: authConfig.sessionSecret,
      nowMs: nowMs(),
    });
    if (!auth.ok) {
      if (auth.statusCode === 401 && typeof req.headers.authorization === 'string') {
        const bearerMatch = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization.trim());
        if (bearerMatch?.[1]) {
          const verifiedMcp = verifyMcpJwt(
            bearerMatch[1],
            authConfig.sessionSecret,
            Math.floor(nowMs() / 1000),
          );
          if (verifiedMcp.ok) {
            const claims = verifiedMcp.claims;
            const revBefore = sessionBridge?.hydratedSessionRevision ?? 0;
            let persisted = await controlPlaneStore.getSession(claims.sid);
            const matchesMcpSession = (
              record: typeof persisted,
            ): record is NonNullable<typeof persisted> =>
              record !== null &&
              record.clientType === 'MCP' &&
              record.userId === claims.sub &&
              typeof record.deviceCodeId === 'string' &&
              record.deviceCodeId.length > 0 &&
              record.deviceCodeId === claims.dcid;
            let persistedMatches = matchesMcpSession(persisted);
            const persistedRevoked = persistedMatches && persisted!.status === 'revoked';
            const persistedStale =
              persistedMatches && persisted!.securityEpoch < epochState.globalEpoch;
            const jwtStale = claims.ep !== epochState.globalEpoch;

            if (persistedRevoked || persistedStale || jwtStale || epochState.killSwitchActive) {
              sendError(
                res,
                403,
                epochState.killSwitchActive ? 'KILL_SWITCH_ACTIVE' : 'SESSION_REVOKED',
                epochState.killSwitchActive
                  ? 'Emergency kill-switch is active'
                  : persistedStale || jwtStale
                    ? 'Security epoch mismatch'
                    : 'MCP session has been revoked',
                'PURGE_LOCAL_CACHE',
              );
              return null;
            }
            if (
              persistedMatches &&
              persisted!.status === 'active' &&
              persisted!.securityEpoch === epochState.globalEpoch &&
              persisted!.expiresAtMs > nowMs() &&
              sessionBridge
            ) {
              // Guard against TOCTOU L1 cache poisoning across concurrent revocations.
              const epochRevBefore = epochState.sessionRevision ?? 1;
              const latestEpoch = await controlPlaneStore.getSecurityEpoch();
              const revAdvanced =
                sessionBridge.hydratedSessionRevision !== revBefore ||
                (latestEpoch.sessionRevision ?? 1) > epochRevBefore ||
                latestEpoch.globalEpoch !== epochState.globalEpoch ||
                latestEpoch.killSwitchActive !== epochState.killSwitchActive;
              if (revAdvanced) {
                epochState = await syncControlPlaneEpoch();
                persisted = await controlPlaneStore.getSession(claims.sid);
                persistedMatches = matchesMcpSession(persisted);
                const refreshedRevoked = persistedMatches && persisted!.status === 'revoked';
                const refreshedStale =
                  persistedMatches && persisted!.securityEpoch < epochState.globalEpoch;
                const refreshedJwtStale = claims.ep !== epochState.globalEpoch;
                if (
                  refreshedRevoked ||
                  refreshedStale ||
                  refreshedJwtStale ||
                  epochState.killSwitchActive
                ) {
                  sendError(
                    res,
                    403,
                    epochState.killSwitchActive ? 'KILL_SWITCH_ACTIVE' : 'SESSION_REVOKED',
                    epochState.killSwitchActive
                      ? 'Emergency kill-switch is active'
                      : refreshedStale || refreshedJwtStale
                        ? 'Security epoch mismatch'
                        : 'MCP session has been revoked',
                    'PURGE_LOCAL_CACHE',
                  );
                  return null;
                }
              }
              if (
                persistedMatches &&
                persisted!.status === 'active' &&
                persisted!.securityEpoch === epochState.globalEpoch &&
                persisted!.expiresAtMs > nowMs()
              ) {
                const preHydrateBridgeRev = sessionBridge.hydratedSessionRevision;
                const preHydrateEpochRev = epochState.sessionRevision ?? 1;
                await sessionBridge.hydrateSession(persisted!);
                const postHydrateEpoch = await controlPlaneStore.getSecurityEpoch();
                if (
                  (postHydrateEpoch.sessionRevision ?? 1) > preHydrateEpochRev ||
                  sessionBridge.hydratedSessionRevision !== preHydrateBridgeRev
                ) {
                  await sessionBridge.invalidateCacheForRevision(
                    postHydrateEpoch.sessionRevision ?? preHydrateEpochRev + 1,
                  );
                  sendError(
                    res,
                    403,
                    postHydrateEpoch.killSwitchActive ? 'KILL_SWITCH_ACTIVE' : 'SESSION_REVOKED',
                    postHydrateEpoch.killSwitchActive
                      ? 'Emergency kill-switch is active'
                      : 'MCP session has been revoked',
                    'PURGE_LOCAL_CACHE',
                  );
                  return null;
                }
                auth = authenticateMcpRequest(req, {
                  sessionStore,
                  sessionSecret: authConfig.sessionSecret,
                  nowMs: nowMs(),
                });
              }
            }
          }
        }
      }
      if (!auth.ok) {
        if (epochState.killSwitchActive && auth.code === 'SESSION_REVOKED') {
          sendError(
            res,
            403,
            'KILL_SWITCH_ACTIVE',
            'Emergency kill-switch is active',
            'PURGE_LOCAL_CACHE',
          );
          return null;
        }
        sendAuthFailure(res, auth);
        return null;
      }
    }
    if (!ensureMcpRuntimeAvailable(res, epochState)) {
      return null;
    }
    if (!(await enforceLoginAllowlistForSession(res, auth.session))) {
      return null;
    }
    return {
      session: auth.session,
      epochState,
      scope: auth.jwtClaims.scope,
      clientId: auth.jwtClaims.client_id,
      dcid: auth.jwtClaims.dcid,
    };
  }

  async function requireMcpStreamableHttpAuth(
    req: IncomingMessage,
    res: ServerResponse,
    corsHeaders: Record<string, string>,
  ): Promise<McpAuthenticatedContext | null> {
    let epochState = await syncControlPlaneEpoch();
    const hasAuthHeader =
      typeof req.headers.authorization === 'string' && req.headers.authorization.trim().length > 0;
    let auth = authenticateMcpRequest(req, {
      sessionStore,
      sessionSecret: authConfig.sessionSecret,
      nowMs: nowMs(),
    });
    if (!auth.ok) {
      let code: 'AUTH_REQUIRED' | 'SESSION_REVOKED' =
        auth.code === 'SESSION_REVOKED' ? 'SESSION_REVOKED' : 'AUTH_REQUIRED';
      let message = auth.message;

      if (auth.statusCode === 401 && typeof req.headers.authorization === 'string') {
        const bearerMatch = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization.trim());
        if (bearerMatch?.[1]) {
          const verifiedMcp = verifyMcpJwt(
            bearerMatch[1],
            authConfig.sessionSecret,
            Math.floor(nowMs() / 1000),
          );
          if (verifiedMcp.ok) {
            const claims = verifiedMcp.claims;
            const revBefore = sessionBridge?.hydratedSessionRevision ?? 0;
            let persisted = await controlPlaneStore.getSession(claims.sid);
            const matchesMcpSession = (
              record: typeof persisted,
            ): record is NonNullable<typeof persisted> =>
              record !== null &&
              record.clientType === 'MCP' &&
              record.userId === claims.sub &&
              typeof record.deviceCodeId === 'string' &&
              record.deviceCodeId.length > 0 &&
              record.deviceCodeId === claims.dcid;
            let persistedMatches = matchesMcpSession(persisted);
            const persistedRevoked = persistedMatches && persisted!.status === 'revoked';
            const persistedStale =
              persistedMatches && persisted!.securityEpoch < epochState.globalEpoch;
            const jwtStale = claims.ep !== epochState.globalEpoch;

            if (
              epochState.killSwitchActive &&
              (persistedRevoked || persistedStale || jwtStale || persistedMatches)
            ) {
              sendError(
                res,
                403,
                'KILL_SWITCH_ACTIVE',
                'Emergency kill-switch is active',
                'PURGE_LOCAL_CACHE',
                { ...corsHeaders, 'mcp-protocol-version': MCP_PROTOCOL_VERSION },
              );
              return null;
            }
            if (persistedRevoked || persistedStale || jwtStale) {
              code = 'SESSION_REVOKED';
              message =
                persistedStale || jwtStale
                  ? 'Security epoch mismatch'
                  : 'MCP session has been revoked';
            } else if (
              persistedMatches &&
              persisted!.status === 'active' &&
              persisted!.securityEpoch === epochState.globalEpoch &&
              persisted!.expiresAtMs > nowMs() &&
              sessionBridge
            ) {
              // Guard against TOCTOU L1 cache poisoning across concurrent revocations.
              const epochRevBefore = epochState.sessionRevision ?? 1;
              const latestEpoch = await controlPlaneStore.getSecurityEpoch();
              const revAdvanced =
                sessionBridge.hydratedSessionRevision !== revBefore ||
                (latestEpoch.sessionRevision ?? 1) > epochRevBefore ||
                latestEpoch.globalEpoch !== epochState.globalEpoch ||
                latestEpoch.killSwitchActive !== epochState.killSwitchActive;
              if (revAdvanced) {
                epochState = await syncControlPlaneEpoch();
                persisted = await controlPlaneStore.getSession(claims.sid);
                persistedMatches = matchesMcpSession(persisted);
                const refreshedRevoked = persistedMatches && persisted!.status === 'revoked';
                const refreshedStale =
                  persistedMatches && persisted!.securityEpoch < epochState.globalEpoch;
                const refreshedJwtStale = claims.ep !== epochState.globalEpoch;
                if (
                  epochState.killSwitchActive &&
                  (refreshedRevoked || refreshedStale || refreshedJwtStale || persistedMatches)
                ) {
                  sendError(
                    res,
                    403,
                    'KILL_SWITCH_ACTIVE',
                    'Emergency kill-switch is active',
                    'PURGE_LOCAL_CACHE',
                    { ...corsHeaders, 'mcp-protocol-version': MCP_PROTOCOL_VERSION },
                  );
                  return null;
                }
                if (refreshedRevoked || refreshedStale || refreshedJwtStale) {
                  code = 'SESSION_REVOKED';
                  message =
                    refreshedStale || refreshedJwtStale
                      ? 'Security epoch mismatch'
                      : 'MCP session has been revoked';
                  persistedMatches = false;
                }
              }
              if (
                persistedMatches &&
                persisted!.status === 'active' &&
                persisted!.securityEpoch === epochState.globalEpoch &&
                persisted!.expiresAtMs > nowMs()
              ) {
                const preHydrateBridgeRev = sessionBridge.hydratedSessionRevision;
                const preHydrateEpochRev = epochState.sessionRevision ?? 1;
                await sessionBridge.hydrateSession(persisted!);
                const postHydrateEpoch = await controlPlaneStore.getSecurityEpoch();
                if (
                  (postHydrateEpoch.sessionRevision ?? 1) > preHydrateEpochRev ||
                  sessionBridge.hydratedSessionRevision !== preHydrateBridgeRev
                ) {
                  await sessionBridge.invalidateCacheForRevision(
                    postHydrateEpoch.sessionRevision ?? preHydrateEpochRev + 1,
                  );
                  if (postHydrateEpoch.killSwitchActive) {
                    sendError(
                      res,
                      403,
                      'KILL_SWITCH_ACTIVE',
                      'Emergency kill-switch is active',
                      'PURGE_LOCAL_CACHE',
                      { ...corsHeaders, 'mcp-protocol-version': MCP_PROTOCOL_VERSION },
                    );
                    return null;
                  }
                  code = 'SESSION_REVOKED';
                  message = 'MCP session has been revoked';
                } else {
                  auth = authenticateMcpRequest(req, {
                    sessionStore,
                    sessionSecret: authConfig.sessionSecret,
                    nowMs: nowMs(),
                  });
                }
              }
            }
          }
        }
      }

      if (!auth.ok) {
        if (epochState.killSwitchActive && auth.code === 'SESSION_REVOKED') {
          sendError(
            res,
            403,
            'KILL_SWITCH_ACTIVE',
            'Emergency kill-switch is active',
            'PURGE_LOCAL_CACHE',
            { ...corsHeaders, 'mcp-protocol-version': MCP_PROTOCOL_VERSION },
          );
          return null;
        }

        sendJson(
          res,
          401,
          buildMcpUnauthorizedPayload({ code, message }),
          buildMcpUnauthorizedHeaders({
            hasAuthorizationHeader: hasAuthHeader,
            errorDescription: message,
            corsHeaders,
          }),
        );
        return null;
      }
    }

    if (epochState.killSwitchActive) {
      sendError(
        res,
        403,
        'KILL_SWITCH_ACTIVE',
        'Emergency kill-switch is active',
        'PURGE_LOCAL_CACHE',
        { ...corsHeaders, 'mcp-protocol-version': MCP_PROTOCOL_VERSION },
      );
      return null;
    }
    if (!aiEnabled || !epochState.mcpEnabled) {
      sendError(res, 403, 'MCP_DISABLED', 'MCP access is disabled', undefined, {
        ...corsHeaders,
        'mcp-protocol-version': MCP_PROTOCOL_VERSION,
      });
      return null;
    }
    if (
      !(await enforceLoginAllowlistForSession(res, auth.session, {
        ...corsHeaders,
        'mcp-protocol-version': MCP_PROTOCOL_VERSION,
      }))
    ) {
      return null;
    }
    return {
      session: auth.session,
      epochState,
      scope: auth.jwtClaims.scope,
      clientId: auth.jwtClaims.client_id,
      dcid: auth.jwtClaims.dcid,
    };
  }

  return {
    domainMcpTools,
    mcpRegistry,
    mcpServerInfo,
    defaultAgentGuideClientId,
    agentGuideRegistry,
    ensureMcpRuntimeAvailable,
    requireMcpAuth,
    requireMcpStreamableHttpAuth,
    parseMcpClientMetadata,
  };
}
