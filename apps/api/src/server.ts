import { join, resolve } from 'node:path';
import { createWorkerPoolDataExecutor } from '@local-bi/data-core/server';
import { createLogger, resolveLogLevel } from '@local-bi/logs';
import {
  createControlPlaneStoreFromConfig,
  createLockManager,
  createPlatformServer,
  resolveAiEnabledFromEnv,
  resolveAuthConfigFromEnv,
  resolveDcdnConfigFromEnv,
  resolveDeploymentTopology,
  resolvePlatformAiEnabled,
  resolveRuntimeEnv,
  type PlatformDomainDbOptions,
} from '@local-bi/platform-core';
import { resolveActiveApiDomainId, resolveApiDomainExtensionAsync } from './domain-registry.ts';

function readFlag(args: readonly string[], name: string): string | undefined {
  const idx = args.indexOf(name);
  if (idx >= 0 && idx + 1 < args.length) {
    return args[idx + 1];
  }
  return undefined;
}

const args = process.argv.slice(2);
if (args.includes('--help') || args.includes('-h')) {
  console.log(
    JSON.stringify({
      usage: 'bun apps/api/src/server.ts [--domain <id>] [--lake-root <dir>] [--port <num>]',
      env: [
        'APP_ENV',
        'BI_ENV',
        'SENTRY_ENVIRONMENT',
        'BI_ACTIVE_DOMAIN',
        'BI_DOMAINS_DIR',
        'LAKE_ROOT',
        'API_PORT',
        'AUTH_PROVIDER',
        'AUTH_ALLOW_MOCK_LOGIN',
        'AUTH_SESSION_SECRET',
        'PLATFORM_ADMIN_SUBJECT_IDS',
        'PLATFORM_ADMIN_EMAILS',
        'OIDC_ISSUER',
        'OIDC_AUTHORIZATION_ENDPOINT',
        'OIDC_TOKEN_ENDPOINT',
        'OIDC_USERINFO_ENDPOINT',
        'OIDC_JWKS_URI',
        'OIDC_CLIENT_ID',
        'OIDC_CLIENT_SECRET',
        'OIDC_REDIRECT_URI',
        'OIDC_SCOPES',
        'OIDC_DISPLAY_NAME',
        'FEISHU_APP_ID',
        'FEISHU_APP_SECRET',
        'FEISHU_REDIRECT_URI',
        'FEISHU_OAUTH_SCOPES',
        'FEISHU_HTTP_TIMEOUT_MS',
        'FEISHU_CONTACT_ENRICHMENT_TIMEOUT_MS',
        'FEISHU_ORG_TREE_BACKGROUND_PREWARM',
        'COOKIE_SECURE',
        'AUTH_ALLOWED_ORIGINS',
        'ALLOW_SIMULATE_REVOKED',
        'AUTH_JWT_TTL_SECONDS',
        'AUTH_SESSION_TTL_SECONDS',
        'EDGE_SIGNATURE_TTL_SECONDS',
        'AUTH_EDGE_SIGNING_SECRET',
        'ORG_SYNC_SNAPSHOT_PATH',
        'ORG_SYNC_CB_MAX_RATIO',
        'ORG_SYNC_CB_MIN_BASELINE',
        'ORG_SYNC_RECONCILE_INTERVAL_MS',
        'ORG_SYNC_AUTO_RECONCILE',
        'FEISHU_USER_ID_TYPE',
        'FEISHU_ADMIN_SUBJECT_IDS',
        'FEISHU_ADMIN_EMAILS',
        'FEISHU_EVENT_ENCRYPT_KEY',
        'FEISHU_EVENT_VERIFICATION_TOKEN',
        'FEISHU_EVENT_MAX_TIMESTAMP_SKEW_SEC',
        'CONTROL_PLANE_DRIVER',
        'CONTROL_PLANE_PG_URL',
        'DATABASE_URL',
        'APP_DOMAIN_DATABASE_URL',
        'ALLOW_SHARED_DOMAIN_PG_URL',
        'CONTROL_PLANE_AUTO_MIGRATE',
        'CONTROL_PLANE_MIGRATIONS_DIR',
        'CONTROL_PLANE_STATE_PATH',
        'DEPLOYMENT_TOPOLOGY',
        'REQUIRE_DUCKDB',
        'CERBOS_MODE',
        'CERBOS_HTTP_URL',
        'CERBOS_ENDPOINT',
        'CERBOS_TIMEOUT_MS',
        'CERBOS_RUNTIME_ENV',
        'MCP_ALLOWED_CLIENT_IDS',
        'MCP_DEVICE_CODE_TTL_SECONDS',
        'MCP_DEVICE_POLL_INTERVAL_SECONDS',
        'MCP_JWT_TTL_SECONDS',
        'MCP_SESSION_TTL_SECONDS',
        'MCP_VERIFICATION_BASE_URL',
        'MCP_MAX_ROWS_PER_CALL',
        'OBJECT_STORAGE_DRIVER',
        'OBJECT_STORAGE_ENDPOINT',
        'OBJECT_STORAGE_REGION',
        'OBJECT_STORAGE_BUCKET',
        'OBJECT_STORAGE_PREFIX',
        'OBJECT_STORAGE_ADDRESSING_STYLE',
        'OBJECT_STORAGE_SIGNING_PROTOCOL',
        'OBJECT_STORAGE_SIGNING_SERVICE',
        'OBJECT_STORAGE_ACCESS_KEY_ID',
        'OBJECT_STORAGE_SECRET_ACCESS_KEY',
        'OBJECT_STORAGE_SESSION_TOKEN',
        'OBJECT_STORAGE_ALLOW_INSECURE_HTTP',
        'LAKE_ARTIFACT_FORMAT',
        'LAKE_PARQUET_COMPRESSION',
        'DCDN_EDGE_CACHE_ENABLED',
        'DCDN_SLICE_PATH_STYLE',
        'DCDN_ENFORCE_ACTIVE_VERSION',
        'CRON_SECRET',
        'INTERNAL_CRON_SECRET',
        'REPORT_SCHEDULER_ENABLED',
        'REPORT_SCHEDULER_INTERVAL_MS',
        'REPORT_LEASE_TTL_MS',
        'REPORT_WEBHOOK_URL',
        'REPORT_WEBHOOK_SECRET',
        'REPORT_FEISHU_WEBHOOK_URL',
        'REPORT_FEISHU_WEBHOOK_SECRET',
        'REPORT_FEISHU_RECEIVE_ID',
        'REPORT_FEISHU_RECEIVE_ID_TYPE',
        'AI_ENABLED',
        'PLATFORM_AI_ENABLED',
        'LOG_LEVEL',
      ],
    }),
  );
  process.exit(0);
}

const domainId = resolveActiveApiDomainId({
  explicitDomainId: readFlag(args, '--domain'),
  env: process.env,
});
const runtimeEnv = resolveRuntimeEnv(process.env);
const apiLogger = createLogger({
  service: 'api',
  env: runtimeEnv,
  domainId,
  level: resolveLogLevel(process.env.LOG_LEVEL),
});
const lakeRoot = resolve(readFlag(args, '--lake-root') ?? process.env.LAKE_ROOT ?? '.local-lake');
const port = Number(readFlag(args, '--port') ?? process.env.API_PORT ?? '3001');
const authConfig = resolveAuthConfigFromEnv(process.env);
const dcdnConfig = resolveDcdnConfigFromEnv(process.env);
const envAiEnabled = resolveAiEnabledFromEnv(process.env);

const defaultControlPlaneStatePath =
  authConfig.controlPlane.statePath ?? join(lakeRoot, '_platform', 'control-plane-state.json');

const domainExtension = await resolveApiDomainExtensionAsync(domainId);

const controlPlaneHandle = createControlPlaneStoreFromConfig({
  config: authConfig.controlPlane,
  defaultStatePath: defaultControlPlaneStatePath,
  tokenEncryptionSecret: authConfig.sessionSecret,
  pgPoolOptions: {
    applicationName: `local-bi-api:${domainId}`,
  },
});

let pgReadiness: Awaited<ReturnType<typeof controlPlaneHandle.ensureReady>> = null;
if (controlPlaneHandle.driver === 'postgres') {
  try {
    pgReadiness = await controlPlaneHandle.ensureReady();
  } catch (err) {
    await controlPlaneHandle.close().catch(() => {});
    apiLogger.error('api_startup_failed', {
      reason: 'postgres_control_plane_readiness_failed',
      controlPlanePgUrl: controlPlaneHandle.redactedPgUrl ?? 'postgres',
      error: err,
    });
    process.exit(1);
  }
}

const resolvedAiEnabled = resolvePlatformAiEnabled({
  domainExtension,
  lakeRoot,
  ...(envAiEnabled !== undefined ? { aiEnabled: envAiEnabled } : {}),
});

const deploymentTopology = resolveDeploymentTopology(process.env);
const lockManager = createLockManager({
  driver: controlPlaneHandle.driver === 'postgres' && controlPlaneHandle.pool ? 'postgres' : 'memory',
  deploymentTopology,
  env: process.env,
  ...(controlPlaneHandle.driver === 'postgres' && controlPlaneHandle.pool
    ? { pgPool: controlPlaneHandle.pool }
    : {}),
});

const allowSharedDomainPgUrl =
  process.env.ALLOW_SHARED_DOMAIN_PG_URL?.trim().toLowerCase() === 'true';
let domainDbOption: PlatformDomainDbOptions | undefined;
if (authConfig.domainDatabaseUrl) {
  domainDbOption = { pgUrl: authConfig.domainDatabaseUrl };
} else if (
  controlPlaneHandle.driver === 'postgres' &&
  allowSharedDomainPgUrl &&
  controlPlaneHandle.pool
) {
  apiLogger.warn('domain_db_shared_control_plane_pg_enabled', {
    domainId,
    reason: 'ALLOW_SHARED_DOMAIN_PG_URL=true',
    controlPlanePgUrl: controlPlaneHandle.redactedPgUrl ?? 'postgres',
  });
  domainDbOption = { executor: controlPlaneHandle.pool };
}

const requireDuckDb =
  process.env.REQUIRE_DUCKDB?.trim().toLowerCase() === 'true' ||
  process.env.REQUIRE_DUCKDB?.trim() === '1';
const needsDuckDb = requireDuckDb || (domainExtension.slices?.length ?? 0) > 0;
const serverDataExecutor = needsDuckDb ? createWorkerPoolDataExecutor() : null;

const server = createPlatformServer({
  domainExtension,
  lakeRoot,
  env: process.env,
  logger: apiLogger.child({ service: 'platform-core' }),
  ...(envAiEnabled !== undefined ? { aiEnabled: envAiEnabled } : {}),
  ...(serverDataExecutor ? { slicePruner: serverDataExecutor } : {}),
  auth: {
    config: authConfig,
  },
  controlPlane: {
    store: controlPlaneHandle.store,
  },
  lockManager,
  events: {
    ...(controlPlaneHandle.driver === 'postgres' && controlPlaneHandle.pool
      ? { pgExecutor: controlPlaneHandle.pool }
      : {}),
    autoStartRelay: true,
  },
  orgSync: {
    autoReconcile: authConfig.orgSync.autoReconcile ?? authConfig.providerId === 'feishu',
    reconcileIntervalMs: authConfig.orgSync.reconcileIntervalMs,
  },
  cerbos: {
    config: authConfig.cerbos,
  },
  dcdn: {
    enabled: dcdnConfig.enabled,
    edgeSlicePathStyle: dcdnConfig.edgeSlicePathStyle,
    enforceActiveVersion: dcdnConfig.enforceActiveVersion,
  },
  reports: {
    ...(process.env.REPORT_SCHEDULER_ENABLED?.trim().toLowerCase() === 'false'
      ? { schedulerEnabled: false }
      : {}),
    ...(process.env.REPORT_SCHEDULER_INTERVAL_MS &&
    Number.isFinite(Number(process.env.REPORT_SCHEDULER_INTERVAL_MS)) &&
    Number(process.env.REPORT_SCHEDULER_INTERVAL_MS) > 0
      ? { schedulerIntervalMs: Number(process.env.REPORT_SCHEDULER_INTERVAL_MS) }
      : {}),
    ...(process.env.REPORT_LEASE_TTL_MS &&
    Number.isFinite(Number(process.env.REPORT_LEASE_TTL_MS)) &&
    Number(process.env.REPORT_LEASE_TTL_MS) > 0
      ? { leaseTtlMs: Number(process.env.REPORT_LEASE_TTL_MS) }
      : {}),
    cronEnv: process.env,
    aiEnv: process.env,
    deliveryEnv: process.env,
  },
  ...(domainDbOption ? { domainDb: domainDbOption } : {}),
});

server.once('close', () => {
  void serverDataExecutor?.dispose();
  void controlPlaneHandle.close();
});

server.listen(port, '127.0.0.1', () => {
  const addr = server.address();
  const boundPort = addr && typeof addr !== 'string' ? addr.port : port;
  apiLogger.info('api_listening', {
    env: runtimeEnv,
    domainId,
    lakeRoot,
    port: boundPort,
    url: `http://127.0.0.1:${boundPort}`,
    providerId: authConfig.providerId,
    cookieSecure: authConfig.cookieSecure,
    allowedOriginsCount: authConfig.allowedOrigins.length,
    deploymentTopology,
    duckdbEnabled: needsDuckDb,
    eventsBackend:
      controlPlaneHandle.driver === 'postgres' && controlPlaneHandle.pool ? 'postgres' : 'memory',
    domainDbConfigured: Boolean(domainDbOption),
    controlPlaneDriver: controlPlaneHandle.driver,
    controlPlanePersisted: true,
    ...(controlPlaneHandle.driver === 'postgres'
      ? {
          controlPlanePgUrl: controlPlaneHandle.redactedPgUrl,
          controlPlaneSchemaReady: pgReadiness?.ready ?? false,
          controlPlaneAppliedMigrations: pgReadiness?.appliedMigrationsCount ?? 0,
        }
      : {
          controlPlaneStatePath: controlPlaneHandle.statePath ?? defaultControlPlaneStatePath,
        }),
    pdpMode: authConfig.cerbos.pdpMode,
    externalCerbosEnabled: authConfig.cerbos.externalCerbosEnabled,
    cerbosMode: authConfig.cerbos.mode,
    objectStorageDriver: authConfig.objectStorage.driver,
    dcdnEnabled: dcdnConfig.enabled,
    dcdnSlicePathStyle: dcdnConfig.edgeSlicePathStyle,
    dcdnEnforceActiveVersion: dcdnConfig.enforceActiveVersion,
    aiEnabled: resolvedAiEnabled,
  });
});
