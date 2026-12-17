import type { IncomingMessage, ServerResponse } from 'node:http';
import type {
  ApiDomainExtension,
  DcdnRoutingPolicySpec,
  DcdnSlicePathStyle,
  DomainSqlExecutor,
  ReportDeliveryAdapter,
} from '@local-bi/contracts';
import type { ReportDeliveryRegistry } from '../reports/delivery.ts';
import type { AuthRuntimeConfig } from '../auth/config.ts';
import type { EdgeSignatureMetricsCollector } from '../auth/edge-signature.ts';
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

export interface PlatformAuthOptions {
  readonly config?: AuthRuntimeConfig;
  readonly provider?: ServerIdentityOrgProvider;
  readonly providerRegistry?: AuthProviderRegistry;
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

export interface PlatformServerOptions {
  readonly domainExtension: ApiDomainExtension;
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
  readonly domainDb?: PlatformDomainDbOptions;
}

export type PlatformRequestHandler = ((
  req: IncomingMessage,
  res: ServerResponse,
) => Promise<void>) & {
  close?: () => Promise<void>;
};
