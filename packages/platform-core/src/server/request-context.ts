import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  DEFAULT_DATA_SOURCE_ACTIONS,
  type AuthorizationPdp,
  type AuthSessionView,
  type CerbosPrincipal,
  type DataSourceAction,
  type DataSourceActionCheckResult,
  type DomainAuditLogInput,
  type DomainSqlExecutor,
  type EffectivePermissionsResponse,
  type ErrorCode,
  type PlatformCsrfCheckResult,
  type PlatformRequestAuthMethod,
  type PlatformRequestContext,
} from '@local-bi/contracts';
import type { PlatformSession } from '../auth/session-store.ts';
import type { ControlPlaneAuditLogger } from '../control-plane/audit.ts';

export class DomainRouteHttpError extends Error {
  readonly statusCode: number;
  readonly code: ErrorCode;

  constructor(statusCode: number, code: ErrorCode, message: string) {
    super(message);
    this.name = 'DomainRouteHttpError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

export function checkEffectiveDataSourceAction(input: {
  readonly effectivePermissions: EffectivePermissionsResponse | null | undefined;
  readonly dataSourceKey: string;
  readonly action: DataSourceAction;
  readonly isAdmin?: boolean;
  readonly isGuest?: boolean;
  readonly externalActionAllowMap?: ReadonlyMap<string, ReadonlySet<string>>;
}): DataSourceActionCheckResult {
  const normalizedKey = typeof input.dataSourceKey === 'string' ? input.dataSourceKey.trim() : '';
  const normalizedAction =
    typeof input.action === 'string' ? input.action.trim().toLowerCase() : '';

  if (!normalizedKey || !normalizedAction) {
    return {
      allowed: false,
      dataSourceKey: normalizedKey,
      action: normalizedAction as DataSourceAction,
      reason: 'invalid_input',
    };
  }

  const effective = input.effectivePermissions;
  const isGuest = input.isGuest === true || effective?.isGuest === true;
  if (isGuest && normalizedAction !== 'read') {
    const existingPerm = effective?.dataSources?.[normalizedKey];
    return {
      allowed: false,
      dataSourceKey: normalizedKey,
      action: normalizedAction as DataSourceAction,
      reason: 'action_not_permitted',
      ...(existingPerm ? { permission: existingPerm } : {}),
    };
  }

  if (input.externalActionAllowMap) {
    const allowedSet = input.externalActionAllowMap.get(normalizedKey);
    if (!allowedSet || !allowedSet.has(normalizedAction)) {
      const existingPerm = effective?.dataSources?.[normalizedKey];
      return {
        allowed: false,
        dataSourceKey: normalizedKey,
        action: normalizedAction as DataSourceAction,
        reason: 'action_not_permitted',
        ...(existingPerm ? { permission: existingPerm } : {}),
      };
    }
  }

  const isAdmin = !isGuest && (input.isAdmin === true || effective?.isAdmin === true);
  if (isAdmin) {
    const existingPerm = effective?.dataSources?.[normalizedKey];
    return {
      allowed: true,
      dataSourceKey: normalizedKey,
      action: normalizedAction as DataSourceAction,
      reason: 'platform_admin',
      ...(existingPerm ? { permission: existingPerm } : {}),
    };
  }

  if (!effective || !effective.dataSources || typeof effective.dataSources !== 'object') {
    return {
      allowed: false,
      dataSourceKey: normalizedKey,
      action: normalizedAction as DataSourceAction,
      reason: 'permissions_unavailable',
    };
  }

  const perm = Object.hasOwn(effective.dataSources, normalizedKey)
    ? effective.dataSources[normalizedKey]
    : undefined;
  if (!perm) {
    return {
      allowed: false,
      dataSourceKey: normalizedKey,
      action: normalizedAction as DataSourceAction,
      reason: 'data_source_not_found',
    };
  }

  if (perm.allowed !== true || perm.enabled === false || perm.mode === 'denied') {
    return {
      allowed: false,
      dataSourceKey: normalizedKey,
      action: normalizedAction as DataSourceAction,
      reason: 'data_source_denied',
      permission: perm,
    };
  }

  const permittedActions =
    Array.isArray(perm.actions) && perm.actions.length > 0
      ? perm.actions
      : DEFAULT_DATA_SOURCE_ACTIONS;
  const normalizedPermitted = new Set(
    permittedActions
      .filter((item): item is string => typeof item === 'string')
      .map((item) => item.trim().toLowerCase())
      .filter((item) => item.length > 0),
  );

  if (!normalizedPermitted.has(normalizedAction)) {
    return {
      allowed: false,
      dataSourceKey: normalizedKey,
      action: normalizedAction as DataSourceAction,
      reason: 'action_not_permitted',
      permission: perm,
    };
  }

  return {
    allowed: true,
    dataSourceKey: normalizedKey,
    action: normalizedAction as DataSourceAction,
    reason: 'action_permitted',
    permission: perm,
  };
}

export async function checkDataSourceActionWithPdp(input: {
  readonly pdp: AuthorizationPdp;
  readonly principal?: CerbosPrincipal;
  readonly effectivePermissions: EffectivePermissionsResponse | null | undefined;
  readonly dataSourceKey: string;
  readonly action: DataSourceAction;
  readonly isAdmin?: boolean;
  readonly resourceId?: string;
  readonly resourceAttr?: Readonly<Record<string, unknown>>;
}): Promise<DataSourceActionCheckResult> {
  return input.pdp.checkDataSourceAction({
    ...(input.principal !== undefined ? { principal: input.principal } : {}),
    effectivePermissions: input.effectivePermissions,
    dataSourceKey: input.dataSourceKey,
    action: input.action,
    ...(input.isAdmin !== undefined ? { isAdmin: input.isAdmin } : {}),
    ...(input.resourceId !== undefined ? { resourceId: input.resourceId } : {}),
    ...(input.resourceAttr !== undefined ? { resourceAttr: input.resourceAttr } : {}),
  });
}

export interface CreatePlatformRequestContextInput {
  readonly domainId: string;
  readonly req: IncomingMessage;
  readonly res: ServerResponse;
  readonly method: string;
  readonly path: string;
  readonly url: URL;
  readonly params: Readonly<Record<string, string>>;
  readonly session: PlatformSession;
  readonly sessionView: AuthSessionView;
  readonly authMethod: PlatformRequestAuthMethod;
  readonly isAdmin: boolean;
  readonly effectivePermissions: EffectivePermissionsResponse;
  readonly externalActionAllowMap?: ReadonlyMap<string, ReadonlySet<string>>;
  readonly auditLogger: ControlPlaneAuditLogger;
  readonly verifyCsrf: () => PlatformCsrfCheckResult;
  readonly domainDb: DomainSqlExecutor | null;
  readonly readJsonBody: (req: IncomingMessage, maxBytes?: number) => Promise<Record<string, unknown>>;
  readonly sendJson: (
    res: ServerResponse,
    statusCode: number,
    payload: unknown,
    extraHeaders?: Record<string, string>,
  ) => void;
  readonly sendError: (
    res: ServerResponse,
    statusCode: number,
    code: ErrorCode,
    message: string,
  ) => void;
}

export function createPlatformRequestContext(
  input: CreatePlatformRequestContextInput,
): PlatformRequestContext {
  const {
    domainId,
    req,
    res,
    method,
    path,
    url,
    params,
    session,
    sessionView,
    authMethod,
    isAdmin,
    effectivePermissions,
    externalActionAllowMap,
    auditLogger,
    verifyCsrf,
    domainDb,
    readJsonBody,
    sendJson,
    sendError,
  } = input;

  const auditLog = async (entry: DomainAuditLogInput): Promise<void> => {
    await auditLogger.logEvent({
      actorUserId: session.user.userId,
      targetUserId: entry.targetUserId ?? null,
      eventAction: entry.eventAction,
      channel: entry.channel ?? 'WEB',
      resourceKind: entry.resourceKind ?? `domain:${domainId}`,
      permHash: session.permHash,
      decision: entry.decision ?? 'ALLOW',
      detail: {
        domainId,
        method,
        path,
        ...(entry.detail ?? {}),
      },
    });
  };

  const checkDataSourceAction = (
    dataSourceKey: string,
    action: DataSourceAction,
  ): DataSourceActionCheckResult =>
    checkEffectiveDataSourceAction({
      effectivePermissions,
      dataSourceKey,
      action,
      isAdmin,
      isGuest: session.user.isGuest === true,
      ...(externalActionAllowMap ? { externalActionAllowMap } : {}),
    });

  const requireDataSourceAction = (
    dataSourceKey: string,
    action: DataSourceAction,
  ): DataSourceActionCheckResult => {
    const result = checkDataSourceAction(dataSourceKey, action);
    if (!result.allowed) {
      throw new DomainRouteHttpError(
        403,
        'FORBIDDEN',
        `Action "${result.action || action}" on data source "${result.dataSourceKey || dataSourceKey}" is denied (${result.reason ?? 'policy_denied'})`,
      );
    }
    return result;
  };

  const requireDomainDb = (): DomainSqlExecutor => {
    if (!domainDb) {
      throw new DomainRouteHttpError(
        503,
        'DOMAIN_DB_UNAVAILABLE',
        'Domain OLTP database channel is not configured',
      );
    }
    return domainDb;
  };

  return {
    domainId,
    method,
    path,
    url,
    params,
    user: session.user,
    session: sessionView,
    authMethod,
    isAdmin,
    effectivePermissions,
    verifyCsrf,
    auditLog,
    checkDataSourceAction,
    requireDataSourceAction,
    domainDb,
    requireDomainDb,
    readJsonBody: (maxBytes?: number) => readJsonBody(req, maxBytes),
    sendJson: (statusCode: number, payload: unknown, extraHeaders?: Record<string, string>) =>
      sendJson(res, statusCode, payload, extraHeaders),
    sendError: (statusCode: number, code: ErrorCode, message: string) =>
      sendError(res, statusCode, code, message),
  };
}
