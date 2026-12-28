import type { IncomingMessage, ServerResponse } from 'node:http';
import type {
  AuthorizationPdp,
  AuthSessionView,
  AuthUserIdentity,
  CerbosPrincipal,
  DataSourceAction,
  DataSourceActionCheckResult,
  EffectiveDataSourcePermission,
  EffectivePermissionsResponse,
  ErrorCode,
  PermAuditChannel,
  PermAuditDecision,
  SecurityEpochState,
  StatusViewerRole,
} from '@local-bi/contracts';
import type { Logger } from '@local-bi/logs';
import type { AuthMethod, SameOriginCheckResult } from '../../auth/middleware.ts';
import type { PlatformSession } from '../../auth/session-store.ts';

export type RouteAuthLevel =
  | { readonly kind: 'public' }
  | {
      readonly kind: 'authenticated';
      readonly allowGuest?: boolean;
      readonly skipCsrf?: boolean;
    }
  | {
      readonly kind: 'admin';
      readonly skipCsrf?: boolean;
      readonly resourceKind?: string;
    }
  | {
      readonly kind: 'dataSource';
      readonly dataSourceKey: string;
      readonly action: DataSourceAction;
      readonly allowGuest?: boolean;
      readonly skipCsrf?: boolean;
      readonly resourceKind?: string;
    };

export interface TypedHttpAuthenticatedIdentity {
  readonly session: PlatformSession;
  readonly sessionView?: AuthSessionView;
  readonly authMethod: AuthMethod;
  readonly isAdmin?: boolean;
  readonly principal?: CerbosPrincipal;
  readonly effectivePermissions?: EffectivePermissionsResponse | null;
  readonly externalActionAllowMap?: ReadonlyMap<string, ReadonlySet<string>>;
  readonly policyRevision?: number;
  readonly epochState?: SecurityEpochState;
}

export interface TypedHttpAuthFailure {
  readonly ok: false;
  readonly statusCode: 401 | 403 | 503;
  readonly code: ErrorCode;
  readonly message: string;
  readonly action?: 'PURGE_LOCAL_CACHE' | 'REAUTHENTICATE' | 'RELOAD_POLICY';
  readonly policyRevision?: number;
  readonly permHash?: string;
  readonly setCookies?: readonly string[];
  readonly alreadyAudited?: boolean;
}

export type TypedHttpAuthResult =
  | ({ readonly ok: true } & TypedHttpAuthenticatedIdentity)
  | TypedHttpAuthFailure;

export interface TypedHttpAuditEntry {
  readonly actorUserId: string | null;
  readonly eventAction: string;
  readonly channel: PermAuditChannel;
  readonly resourceKind: string | null;
  readonly permHash?: string | null;
  readonly decision: PermAuditDecision;
  readonly detail?: Readonly<Record<string, unknown>>;
}

/**
 * Minimal runtime auth/PDP abstraction consumed by declarative `authz(...)` middleware.
 * Intentionally decoupled from `server/runtime.ts` internals to prevent circular dependencies.
 */
export interface TypedHttpAuthzRuntime {
  authenticate(input: {
    readonly request: Request;
    readonly incoming?: IncomingMessage;
    readonly requireAdmin?: boolean;
    readonly allowGuest?: boolean;
    readonly resourceKind?: string;
  }): Promise<TypedHttpAuthResult> | TypedHttpAuthResult;

  resolveOptionalViewerRole?(input: {
    readonly request: Request;
    readonly incoming?: IncomingMessage;
  }): Promise<StatusViewerRole> | StatusViewerRole;

  readonly pdp?: Pick<AuthorizationPdp, 'mode' | 'checkDataSourceAction'>;
  readonly allowedOrigins?: readonly string[];
  readonly cookieSecure?: boolean;

  verifyCsrf?(input: {
    readonly request: Request;
    readonly incoming?: IncomingMessage;
    readonly authMethod: AuthMethod;
  }): SameOriginCheckResult;

  auditLog?(entry: TypedHttpAuditEntry): Promise<void> | void;
}

export interface TypedPlatformBindings {
  readonly incoming?: IncomingMessage;
  readonly outgoing?: ServerResponse;
}

export interface TypedPlatformVariables {
  requestId: string;
  logger: Logger;
  authzRuntime?: TypedHttpAuthzRuntime;
  authLevel?: RouteAuthLevel['kind'];
  viewerRole?: StatusViewerRole;
  session?: PlatformSession;
  sessionView?: AuthSessionView;
  user?: AuthUserIdentity;
  authMethod?: AuthMethod;
  isAdmin?: boolean;
  principal?: CerbosPrincipal;
  effectivePermissions?: EffectivePermissionsResponse | null;
  epochState?: SecurityEpochState;
  dataSourceDecision?: DataSourceActionCheckResult;
  dataSourcePermission?: EffectiveDataSourcePermission;
  validationErrorCode?: ErrorCode;
}

export interface TypedPlatformEnv {
  Bindings: TypedPlatformBindings;
  Variables: TypedPlatformVariables;
}
