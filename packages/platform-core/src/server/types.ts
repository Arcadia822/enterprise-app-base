import type { IncomingMessage, ServerResponse } from 'node:http';
import type {
  ApiDomainExtension,
  AuthProviderId,
  DcdnRoutingPolicySpec,
  DcdnSlicePathStyle,
  DomainPermissionsCatalog,
  DomainSqlExecutor,
  EnterpriseAppConfigOverride,
  NotificationMessage,
  NotificationProvider,
  NotificationProviderId,
  NotificationSendResult,
  PartialEnterpriseAppFeatureFlags,
  PartialEnterpriseAppProvidersConfig,
  PermissionsPolicyConfig,
  ReportDeliveryAdapter,
} from '@local-bi/contracts';
import type { Logger } from '@local-bi/logs';
import type { ReportDeliveryRegistry } from '../reports/delivery.ts';
import type { AuthRuntimeConfig } from '../auth/config.ts';
import type { EdgeSignatureMetricsCollector } from '../auth/edge-signature.ts';
import type {
  MockAuthCustomization,
  MockProviderOptions,
} from '../auth/mock-provider.ts';
import type { OAuthTransactionStore } from '../auth/oauth-state.ts';
import type { AuthProviderRegistry } from '../auth/provider-registry.ts';
import type { ServerIdentityOrgProvider } from '../auth/provider-types.ts';
import type { SessionStore } from '../auth/session-store.ts';
import type {
  CerbosRuntimeConfig,
  CerbosRuntimeEnv,
  CerbosService,
  CompiledDuckDbWhere,
} from '../cerbos/index.ts';
import type { ControlPlaneAuditLogger } from '../control-plane/audit.ts';
import type { PgPoolLike, PgSqlExecutor } from '../control-plane/pg-executor.ts';
import type { ControlPlaneStore } from '../control-plane/store.ts';
import type { ObjectStorageAdapter } from '../lake/object-storage.ts';
import type {
  OrgDirectoryStore,
  OrgSyncCircuitBreakerOptions,
  OrgSyncService,
} from '../org-sync/index.ts';
import type {
  EnterpriseProviderRegistries,
  NotificationProviderRegistry,
  NotificationProviderResolveConfig,
} from '../providers/index.ts';
import type { OnRumTelemetryHook } from '../telemetry/rum.ts';

export interface DomainDefaultPermissionsContext {
  readonly authProvider: AuthProviderId | string;
  readonly defaultMockAllowedUserIds?: readonly string[];
}

export type DomainDefaultPermissionsFactory = (
  catalog: DomainPermissionsCatalog | undefined,
  ctx: DomainDefaultPermissionsContext,
) => PermissionsPolicyConfig;

export type PlatformDomainFeatureFlags = PartialEnterpriseAppFeatureFlags;

export interface PlatformDomainBackendSpiHooks {
  readonly createDefaultPermissionsConfig?: DomainDefaultPermissionsFactory;
  readonly mockAuth?: MockAuthCustomization;
  readonly aiEnabled?: boolean;
  readonly features?: PlatformDomainFeatureFlags;
  readonly providers?: PartialEnterpriseAppProvidersConfig;
}

export interface PlatformNotificationServiceLike {
  readonly provider: NotificationProvider;
  readonly providerId: NotificationProviderId;
  send(message: NotificationMessage, signal?: AbortSignal): Promise<NotificationSendResult>;
  verifyConnection(): Promise<{ readonly ok: boolean; readonly detail?: string }>;
}

export interface PlatformNotificationsOptions {
  readonly notificationService?: PlatformNotificationServiceLike;
  readonly notificationProvider?: NotificationProvider;
  readonly notificationProviderRegistry?: NotificationProviderRegistry;
  readonly notificationProviderId?: NotificationProviderId;
  readonly notificationProviderConfig?: NotificationProviderResolveConfig;
  readonly notificationEnv?: Readonly<Record<string, string | undefined>>;
  readonly bridgeNotificationToReportDelivery?: boolean;
}

export type ApiDomainExtensionWithBackendSpi = ApiDomainExtension & PlatformDomainBackendSpiHooks;

export interface PlatformAuthOptions {
  readonly config?: AuthRuntimeConfig;
  readonly provider?: ServerIdentityOrgProvider;
  readonly providerRegistry?: AuthProviderRegistry;
  readonly mock?: MockProviderOptions;
  readonly sessionStore?: SessionStore;
  readonly oauthTransactionStore?: OAuthTransactionStore;
  readonly allowSimulateRevoked?: boolean;
  readonly nowMs?: () => number;
}

export interface PlatformOrgSyncOptions {
  readonly store?: OrgDirectoryStore;
  readonly service?: OrgSyncService;
  readonly snapshotPath?: string;
  readonly circuitBreaker?: OrgSyncCircuitBreakerOptions;
  readonly autoReconcile?: boolean;
  readonly reconcileIntervalMs?: number;
}

export interface PlatformControlPlaneOptions {
  readonly store?: ControlPlaneStore;
  readonly auditLogger?: ControlPlaneAuditLogger;
  readonly statePath?: string | null;
}

export interface PlatformCerbosOptions {
  readonly service?: CerbosService;
  readonly config?: CerbosRuntimeConfig;
  readonly runtimeEnv?: CerbosRuntimeEnv;
}

export interface PlatformDcdnOptions {
  readonly enabled?: boolean;
  readonly edgeSlicePathStyle?: DcdnSlicePathStyle;
  readonly enforceActiveVersion?: boolean;
  readonly policy?: DcdnRoutingPolicySpec;
  readonly metrics?: EdgeSignatureMetricsCollector;
}

export interface ServerSlicePruner {
  pruneParquetBuffer(input: {
    readonly bytes: Uint8Array;
    readonly compiledWhere: CompiledDuckDbWhere;
    readonly viewName?: string;
    readonly allowedColumns?: readonly string[];
    readonly excludedColumns?: readonly string[];
  }): Promise<{ readonly bytes: Uint8Array; readonly rowCount: number }>;
  queryParquetRows(input: {
    readonly bytes: Uint8Array;
    readonly compiledWhere: CompiledDuckDbWhere;
    readonly limit: number;
    readonly offset: number;
    readonly allowedColumns?: readonly string[];
    readonly excludedColumns?: readonly string[];
  }): Promise<{ readonly rows: readonly Record<string, unknown>[]; readonly totalCount: number }>;
  inspectParquetColumns?(bytes: Uint8Array): Promise<readonly string[]>;
}

export interface PlatformMcpOptions {
  readonly serverName?: string;
  readonly serverVersion?: string;
}

export interface PlatformReportsOptions {
  readonly schedulerEnabled?: boolean;
  readonly schedulerIntervalMs?: number;
  readonly schedulerOwnerId?: string;
  readonly leaseTtlMs?: number;
  readonly cronSecret?: string;
  readonly cronEnv?: Readonly<Record<string, string | undefined>>;
  readonly deliveryRegistry?: ReportDeliveryRegistry;
  readonly deliveryAdapters?: readonly ReportDeliveryAdapter[];
  readonly deliveryEnv?: Readonly<Record<string, string | undefined>>;
  readonly deliveryFetchImpl?: typeof fetch;
  readonly deliveryTimeoutMs?: number;
  readonly allowPrivateNetworkDeliveryUrls?: boolean;
  readonly aiEnv?: Readonly<Record<string, string | undefined>>;
  readonly aiFetchImpl?: typeof fetch;
}

export interface PlatformDomainDbOptions {
  /**
   * Least-privilege OLTP PostgreSQL executor (`app_domain_rw` role) injected into
   * controlled domain HTTP routes (`PlatformRequestContext.domainDb`) and writable MCP tools.
   * Never wire `app_control_rw` here.
   */
  readonly executor?: DomainSqlExecutor | PgPoolLike | PgSqlExecutor;
  /** Optional PostgreSQL connection string (`APP_DOMAIN_DATABASE_URL`) when executor is not injected. */
  readonly pgUrl?: string;
}

export interface PlatformTelemetryOptions {
  /** Optional zero-PII Web RUM telemetry hook invoked when `POST /api/telemetry/rum` accepts a beacon. */
  readonly onRumTelemetry?: OnRumTelemetryHook;
  /** Optional explicit domain route allowlist for closed-cardinality RUM route normalization. */
  readonly allowedRoutes?: readonly string[];
  /** Sliding-window rate-limit window duration in milliseconds (default 60_000). */
  readonly rateLimitWindowMs?: number;
  /** Max RUM beacons accepted per IP per window (default 60). */
  readonly rateLimitMaxPerIp?: number;
  /** Upper bound on tracked IP rate-limit buckets in memory (default 4096). */
  readonly maxRateLimitBuckets?: number;
}

export interface PlatformServerOptions {
  readonly domainExtension: ApiDomainExtensionWithBackendSpi;
  readonly lakeRoot: string;
  readonly objectStorage?: ObjectStorageAdapter;
  readonly slicePruner?: ServerSlicePruner;
  readonly auth?: PlatformAuthOptions;
  readonly orgSync?: PlatformOrgSyncOptions;
  readonly controlPlane?: PlatformControlPlaneOptions;
  readonly cerbos?: PlatformCerbosOptions;
  readonly dcdn?: PlatformDcdnOptions;
  readonly mcp?: PlatformMcpOptions;
  readonly reports?: PlatformReportsOptions;
  readonly notifications?: PlatformNotificationsOptions;
  readonly domainDb?: PlatformDomainDbOptions;
  readonly telemetry?: PlatformTelemetryOptions;
  /** Shorthand zero-PII Web RUM telemetry hook for `POST /api/telemetry/rum`. */
  readonly onRumTelemetry?: OnRumTelemetryHook;
  readonly logger?: Logger;
  readonly createDefaultPermissionsConfig?: DomainDefaultPermissionsFactory;
  /**
   * Declarative enterprise application configuration override (`features`, `providers`, `env`, `domainId`).
   * Takes highest precedence over environment variables, domain defaults, and platform defaults.
   */
  readonly appConfig?: EnterpriseAppConfigOverride;
  /** Optional environment dictionary forwarded to `resolveEnterpriseAppConfig` (defaults to `{}`). */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** Optional pluggable provider registries (`sso`, `storage`, `notifications`). */
  readonly providers?: Partial<EnterpriseProviderRegistries>;
  /**
   * Enable or disable backend AI / Agent / MCP routes and LLM report synthesis.
   * Defaults to `true` for backward compatibility unless disabled via this option or
   * domain feature flags (`domainExtension.features?.ai === false`, `domainExtension.features?.aiEnabled === false`,
   * or `domainExtension.aiEnabled === false`).
   */
  readonly aiEnabled?: boolean;
}

export type PlatformRequestHandler = ((
  req: IncomingMessage,
  res: ServerResponse,
) => Promise<void>) & {
  close?: () => Promise<void>;
};
