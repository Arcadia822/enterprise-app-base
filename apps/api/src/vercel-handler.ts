import { existsSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createWorkerPoolDataExecutor } from '@local-bi/data-core/server';
import { createLogger, resolveLogLevel, type Logger } from '@local-bi/logs';
import {
  createControlPlaneStoreFromConfig,
  createLockManager,
  createPgPoolExecutor,
  createPlatformRequestHandler,
  redactPostgresUrl,
  resolveAiEnabledFromEnv,
  resolveAuthConfigFromEnv,
  resolveDcdnConfigFromEnv,
  resolveDeploymentTopology,
  resolveRuntimeEnv,
  type ControlPlaneStore,
  type ControlPlaneStoreHandle,
  type CreateControlPlaneStoreOptions,
  type OAuthTransactionStore,
  type PgPoolLike,
  type PlatformDomainDbOptions,
  type PlatformRequestHandler,
} from '@local-bi/platform-core';
import {
  assertSupportedApiDomain,
  getRegisteredApiDomainExtension,
  resolveActiveApiDomainId,
  resolveApiDomainExtensionAsync,
} from './domain-registry.ts';

const moduleDir = dirname(fileURLToPath(import.meta.url));

export interface CreateVercelHandlerOverrides {
  readonly env?: Record<string, string | undefined>;
  readonly lakeRoot?: string;
  readonly duckdbDistDir?: string;
  readonly domainId?: string;
  readonly controlPlaneStore?: ControlPlaneStore;
  readonly oauthTransactionStore?: OAuthTransactionStore;
  readonly pgPoolFactory?: CreateControlPlaneStoreOptions['poolFactory'];
  readonly logger?: Logger;
}

export function restoreVercelRequestUrl(rawUrl: string | undefined): string {
  const input = rawUrl && rawUrl.length > 0 ? rawUrl : '/';
  const qIndex = input.indexOf('?');
  if (qIndex < 0) {
    return input;
  }

  const rawQuery = input.slice(qIndex + 1);
  const rawSegments = rawQuery.split('&');
  let rawPathParam: string | null = null;
  const remainingParts: string[] = [];

  for (const segment of rawSegments) {
    if (!segment) {
      continue;
    }
    const eqIndex = segment.indexOf('=');
    const rawKey = eqIndex >= 0 ? segment.slice(0, eqIndex) : segment;
    const rawVal = eqIndex >= 0 ? segment.slice(eqIndex + 1) : '';
    let decodedKey: string;
    try {
      decodedKey = decodeURIComponent(rawKey);
    } catch {
      decodedKey = rawKey;
    }
    if (decodedKey === '__path' && rawPathParam === null) {
      rawPathParam = rawVal;
      continue;
    }
    remainingParts.push(segment);
  }

  if (rawPathParam === null) {
    return input;
  }

  const embeddedQueryIndex = rawPathParam.indexOf('?');
  const encodedPathOnly =
    embeddedQueryIndex >= 0 ? rawPathParam.slice(0, embeddedQueryIndex) : rawPathParam;
  const embeddedRawQuery =
    embeddedQueryIndex >= 0 ? rawPathParam.slice(embeddedQueryIndex + 1) : '';

  let decodedPath: string;
  if (encodedPathOnly.includes('/')) {
    // Preserve %2F / %5C inside path segments so single-segment route params
    // (e.g. allowlist dept_id/userId entries containing '/') are not split before routing.
    decodedPath = encodedPathOnly
      .split('/')
      .map((seg) =>
        seg
          .split(/(%(?:2[fF]|5[cC]))/g)
          .map((part, idx) => {
            if (idx % 2 === 1) {
              return part;
            }
            try {
              return decodeURIComponent(part);
            } catch {
              return part;
            }
          })
          .join(''),
      )
      .join('/');
  } else {
    // Fully query-encoded __path (e.g. api%2Fpermissions%2Fallowlist%2Fdept%252Fsub):
    // decode once while preserving %5C so %252F becomes %2F (still encoded for segment routing).
    decodedPath = encodedPathOnly
      .split(/(%(?:5[cC]))/g)
      .map((part, idx) => {
        if (idx % 2 === 1) {
          return part;
        }
        try {
          return decodeURIComponent(part);
        } catch {
          return part;
        }
      })
      .join('');
  }
  const safePath = decodedPath.replace(/\?/g, '%3F').replace(/#/g, '%23');
  const leadingSlashPath = safePath.startsWith('/') ? safePath : `/${safePath}`;
  // Prevent protocol-relative `//host/...` from overriding origin when parsed against a base URL.
  const normalizedPath = leadingSlashPath.replace(/^\/{2,}/, '/');

  const queryParts = [
    ...(embeddedRawQuery.length > 0 ? [embeddedRawQuery] : []),
    ...remainingParts,
  ];
  return queryParts.length > 0 ? `${normalizedPath}?${queryParts.join('&')}` : normalizedPath;
}

function resolveDefaultLakeRoot(): string {
  return resolve(process.cwd(), '.local-lake');
}

function resolveDefaultDuckDbDistDir(): string | undefined {
  const candidates = [
    resolve(moduleDir, '../_duckdb'),
    resolve(process.cwd(), 'api/_duckdb'),
  ];
  for (const candidate of candidates) {
    if (existsSync(join(candidate, 'duckdb-node-blocking.cjs'))) {
      return candidate;
    }
  }
  return undefined;
}

function parseRequireDuckDbFlag(env: Readonly<Record<string, string | undefined>>): boolean {
  const raw = env.REQUIRE_DUCKDB?.trim().toLowerCase();
  return raw === 'true' || raw === '1';
}

function assertVercelDuckDbAssets(
  env: Readonly<Record<string, string | undefined>>,
  duckdbDistDir: string | undefined,
): void {
  if (env.VERCEL === '1' && !duckdbDistDir) {
    throw new Error(
      'Bundled DuckDB WASM Node assets (api/_duckdb/duckdb-node-blocking.cjs) were not found in the Vercel deployment package',
    );
  }
}

export function createVercelHandler(
  overrides?: CreateVercelHandlerOverrides,
): PlatformRequestHandler {
  const rawEnv = overrides?.env ?? process.env;
  const env: Record<string, string | undefined> = rawEnv.OBJECT_STORAGE_DRIVER?.trim()
    ? rawEnv
    : { ...rawEnv, OBJECT_STORAGE_DRIVER: 'local' };

  const domainsRoot = env.BI_DOMAINS_DIR?.trim() ? resolve(env.BI_DOMAINS_DIR.trim()) : undefined;
  const domainId = resolveActiveApiDomainId({
    explicitDomainId: overrides?.domainId,
    env,
    domainsRoot,
    allowViteDomainFallback: true,
  });
  const lakeRoot = overrides?.lakeRoot
    ? resolve(overrides.lakeRoot)
    : env.LAKE_ROOT
      ? resolve(env.LAKE_ROOT)
      : resolveDefaultLakeRoot();
  const duckdbDistDir =
    overrides?.duckdbDistDir !== undefined
      ? overrides.duckdbDistDir.trim()
        ? resolve(overrides.duckdbDistDir)
        : undefined
      : resolveDefaultDuckDbDistDir();
  const requireDuckDb = parseRequireDuckDbFlag(env);

  if (requireDuckDb) {
    assertVercelDuckDbAssets(env, duckdbDistDir);
  }

  assertSupportedApiDomain(domainId, domainsRoot, env);

  const authConfig = resolveAuthConfigFromEnv(env);
  const dcdnConfig = resolveDcdnConfigFromEnv(env);
  const envAiEnabled = resolveAiEnabledFromEnv(env);
  const deploymentTopology = resolveDeploymentTopology(env);
  const handlerLogger =
    overrides?.logger ??
    createLogger({
      service: 'api-vercel',
      env: resolveRuntimeEnv(env),
      domainId,
      level: resolveLogLevel(env.LOG_LEVEL),
    });

  let slicePruner: ReturnType<typeof createWorkerPoolDataExecutor> | null = null;
  let sharedDomainPool: PgPoolLike | null = null;

  let controlPlaneHandle: ControlPlaneStoreHandle | null = null;
  let controlPlaneOption: { readonly store?: ControlPlaneStore; readonly statePath?: string | null };
  if (overrides?.controlPlaneStore) {
    controlPlaneOption = { store: overrides.controlPlaneStore };
  } else if (authConfig.controlPlane.driver === 'postgres') {
    controlPlaneHandle = createControlPlaneStoreFromConfig({
      config: authConfig.controlPlane,
      tokenEncryptionSecret: authConfig.sessionSecret,
      ...(overrides?.pgPoolFactory ? { poolFactory: overrides.pgPoolFactory } : {}),
      pgPoolOptions: {
        max: 5,
        applicationName: `local-bi-vercel:${domainId}`,
      },
    });
    controlPlaneOption = { store: controlPlaneHandle.store };
  } else if (authConfig.controlPlane.driver === 'file') {
    controlPlaneHandle = createControlPlaneStoreFromConfig({
      config: authConfig.controlPlane,
      defaultStatePath: join(lakeRoot, '_platform', 'control-plane-state.json'),
      tokenEncryptionSecret: authConfig.sessionSecret,
    });
    controlPlaneOption = { store: controlPlaneHandle.store };
  } else {
    controlPlaneOption = { statePath: null };
  }

  const lockManager = createLockManager({
    driver:
      controlPlaneHandle?.driver === 'postgres' && controlPlaneHandle.pool ? 'postgres' : 'memory',
    deploymentTopology,
    env,
    ...(controlPlaneHandle?.driver === 'postgres' && controlPlaneHandle.pool
      ? { pgPool: controlPlaneHandle.pool }
      : {}),
  });

  const allowSharedDomainPgUrl =
    env.ALLOW_SHARED_DOMAIN_PG_URL?.trim().toLowerCase() === 'true';
  let domainDbOption: PlatformDomainDbOptions | undefined;
  if (authConfig.domainDatabaseUrl) {
    domainDbOption = { pgUrl: authConfig.domainDatabaseUrl };
  } else if (authConfig.controlPlane.driver === 'postgres' && allowSharedDomainPgUrl) {
    if (controlPlaneHandle?.pool) {
      handlerLogger.warn('vercel_domain_db_shared_control_plane_pg_enabled', {
        domainId,
        reason: 'ALLOW_SHARED_DOMAIN_PG_URL=true',
        controlPlanePgUrl: controlPlaneHandle.redactedPgUrl ?? 'postgres',
      });
      domainDbOption = { executor: controlPlaneHandle.pool };
    } else if (authConfig.controlPlane.pgUrl) {
      sharedDomainPool = createPgPoolExecutor({
        connectionString: authConfig.controlPlane.pgUrl,
        max: 5,
        applicationName: `local-bi-vercel-domain-shared:${domainId}`,
        ...(overrides?.pgPoolFactory ? { poolFactory: overrides.pgPoolFactory } : {}),
      });
      handlerLogger.warn('vercel_domain_db_shared_control_plane_pg_enabled', {
        domainId,
        reason: 'ALLOW_SHARED_DOMAIN_PG_URL=true',
        controlPlanePgUrl: redactPostgresUrl(authConfig.controlPlane.pgUrl),
      });
      domainDbOption = { executor: sharedDomainPool };
    }
  }

  const buildPlatformHandler = (
    domainExtension: Awaited<ReturnType<typeof resolveApiDomainExtensionAsync>>,
  ): PlatformRequestHandler => {
    const needsDuckDb = requireDuckDb || (domainExtension.slices?.length ?? 0) > 0;
    if (needsDuckDb) {
      assertVercelDuckDbAssets(env, duckdbDistDir);
      if (!slicePruner) {
        slicePruner = createWorkerPoolDataExecutor({
          ...(duckdbDistDir ? { distDir: duckdbDistDir } : {}),
          poolSize: 1,
        });
      }
    }

    return createPlatformRequestHandler({
      domainExtension,
      lakeRoot,
      env,
      logger: handlerLogger.child({ service: 'platform-core' }),
      ...(envAiEnabled !== undefined ? { aiEnabled: envAiEnabled } : {}),
      ...(needsDuckDb && slicePruner ? { slicePruner } : {}),
      auth: {
        config: authConfig,
        ...(overrides?.oauthTransactionStore
          ? { oauthTransactionStore: overrides.oauthTransactionStore }
          : {}),
      },
      cerbos: { config: authConfig.cerbos },
      controlPlane: controlPlaneOption,
      lockManager,
      events: {
        ...(controlPlaneHandle?.driver === 'postgres' && controlPlaneHandle.pool
          ? { pgExecutor: controlPlaneHandle.pool }
          : {}),
        autoStartRelay: false,
      },
      dcdn: {
        enabled: dcdnConfig.enabled,
        edgeSlicePathStyle: dcdnConfig.edgeSlicePathStyle,
        enforceActiveVersion: dcdnConfig.enforceActiveVersion,
      },
      reports: {
        schedulerEnabled: false,
        cronEnv: env,
        aiEnv: env,
        deliveryEnv: env,
      },
      ...(domainDbOption ? { domainDb: domainDbOption } : {}),
    });
  };

  const preloaded = !domainsRoot ? getRegisteredApiDomainExtension(domainId) : null;
  let resolvedHandler: PlatformRequestHandler | null = preloaded
    ? buildPlatformHandler(preloaded)
    : null;
  let pendingHandlerPromise: Promise<PlatformRequestHandler> | null = null;

  const ensureHandler = async (): Promise<PlatformRequestHandler> => {
    if (resolvedHandler) {
      return resolvedHandler;
    }
    if (!pendingHandlerPromise) {
      pendingHandlerPromise = resolveApiDomainExtensionAsync(domainId, {
        ...(domainsRoot ? { domainsRoot } : {}),
        env,
      })
        .then((ext) => {
          resolvedHandler = buildPlatformHandler(ext);
          return resolvedHandler;
        })
        .catch((err) => {
          pendingHandlerPromise = null;
          throw err;
        });
    }
    return pendingHandlerPromise;
  };

  const vercelHandler: PlatformRequestHandler = async (
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> => {
    if (controlPlaneHandle && controlPlaneHandle.driver === 'postgres') {
      try {
        await controlPlaneHandle.ensureReady();
      } catch (err) {
        handlerLogger.error('vercel_control_plane_unavailable', {
          controlPlanePgUrl: controlPlaneHandle.redactedPgUrl ?? 'postgres',
          error: err,
        });
        if (!res.headersSent) {
          res.statusCode = 503;
          res.setHeader('content-type', 'application/json; charset=utf-8');
          res.setHeader('cache-control', 'no-store');
          res.end(
            JSON.stringify({
              ok: false,
              code: 'CONTROL_PLANE_UNAVAILABLE',
              message: 'Control-plane store is unavailable',
            }),
          );
        }
        return;
      }
    }
    req.url = restoreVercelRequestUrl(req.url);
    let platformHandler: PlatformRequestHandler;
    try {
      platformHandler = await ensureHandler();
    } catch (error) {
      handlerLogger.error('vercel_domain_init_failed', {
        domainId,
        error,
      });
      if (!res.headersSent) {
        const payload = JSON.stringify({
          ok: false,
          code: 'DOMAIN_INIT_ERROR',
          message: 'Failed to initialize domain handler',
        });
        res.statusCode = 500;
        res.setHeader('content-type', 'application/json; charset=utf-8');
        res.setHeader('cache-control', 'no-store');
        res.end(payload);
      }
      return;
    }
    await platformHandler(req, res);
  };

  vercelHandler.close = async (): Promise<void> => {
    await slicePruner?.dispose();
    await resolvedHandler?.close?.();
    await sharedDomainPool?.close?.();
    await controlPlaneHandle?.close?.();
  };

  return vercelHandler;
}

let cachedDefaultHandler: PlatformRequestHandler | null = null;

export default async function handler(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  if (!cachedDefaultHandler) {
    cachedDefaultHandler = createVercelHandler();
  }
  await cachedDefaultHandler(req, res);
}
