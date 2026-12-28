import {
  BUILTIN_STORAGE_PROVIDER_IDS,
  normalizeStorageProviderId,
  type BuiltinStorageProviderId,
  type StorageProviderId,
} from '@local-bi/contracts';
import {
  createObjectStorageFromConfig,
  ObjectStorageConfigError,
  resolveObjectStorageConfigFromEnv,
  type CreateObjectStorageDeps,
  type ObjectStorageAdapter,
  type ObjectStorageRuntimeConfig,
  type ResolveObjectStorageEnvOptions,
} from '../lake/object-storage.ts';
import {
  createProviderRegistry,
  ProviderRegistryError,
  type ProviderFactory,
  type ProviderRegistry,
} from './registry.ts';

export interface StorageProviderResolveConfig {
  readonly runtimeConfig?: Partial<Omit<ObjectStorageRuntimeConfig, 'driver'>> & {
    readonly driver?: StorageProviderId;
  };
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly deps?: CreateObjectStorageDeps;
  readonly envOptions?: ResolveObjectStorageEnvOptions;
  readonly customOptions?: Readonly<Record<string, unknown>>;
}

export type StorageProviderFactory = ProviderFactory<
  StorageProviderResolveConfig,
  ObjectStorageAdapter
>;

export interface StorageProviderRegistry
  extends ProviderRegistry<StorageProviderId, StorageProviderResolveConfig, ObjectStorageAdapter> {
  resolve(id: StorageProviderId, config?: StorageProviderResolveConfig): ObjectStorageAdapter;
  resolveFromEnv(
    env?: Readonly<Record<string, string | undefined>>,
    deps?: CreateObjectStorageDeps,
    envOptions?: ResolveObjectStorageEnvOptions,
  ): ObjectStorageAdapter;
}

export interface CreateStorageProviderRegistryOptions {
  readonly includeBuiltins?: boolean;
}

function buildBuiltinStorageRuntimeConfig(
  driver: BuiltinStorageProviderId,
  config: StorageProviderResolveConfig,
): ObjectStorageRuntimeConfig {
  if (config.runtimeConfig) {
    const rc = config.runtimeConfig;
    const defaultSigningProtocol = driver === 'oss' ? 'oss4' : 'aws4';
    if (driver === 's3' || driver === 'oss' || driver === 'tos') {
      if (!rc.endpoint) {
        throw new ObjectStorageConfigError(
          `OBJECT_STORAGE_DRIVER=${driver} requires endpoint in runtimeConfig`,
        );
      }
      if (!rc.bucket) {
        throw new ObjectStorageConfigError(
          `OBJECT_STORAGE_DRIVER=${driver} requires bucket in runtimeConfig`,
        );
      }
      if (!rc.accessKeyId || !rc.secretAccessKey) {
        throw new ObjectStorageConfigError(
          `OBJECT_STORAGE_DRIVER=${driver} requires accessKeyId and secretAccessKey in runtimeConfig`,
        );
      }
    }
    return {
      driver,
      ...(rc.endpoint !== undefined ? { endpoint: rc.endpoint } : {}),
      region: rc.region ?? (driver === 'local' || driver === 'memory' ? 'local' : ''),
      ...(rc.bucket !== undefined ? { bucket: rc.bucket } : {}),
      prefix: rc.prefix ?? '',
      ...(rc.accessKeyId !== undefined ? { accessKeyId: rc.accessKeyId } : {}),
      ...(rc.secretAccessKey !== undefined ? { secretAccessKey: rc.secretAccessKey } : {}),
      ...(rc.sessionToken !== undefined ? { sessionToken: rc.sessionToken } : {}),
      addressingStyle: rc.addressingStyle ?? 'auto',
      signingProtocol: rc.signingProtocol ?? defaultSigningProtocol,
      ...(rc.signingService !== undefined ? { signingService: rc.signingService } : {}),
      allowInsecureHttp: rc.allowInsecureHttp ?? false,
      ...(rc.rootDir !== undefined ? { rootDir: rc.rootDir } : {}),
    };
  }

  return resolveObjectStorageConfigFromEnv(
    {
      ...config.env,
      OBJECT_STORAGE_DRIVER: driver,
    },
    config.envOptions,
  );
}

export function createStorageProviderRegistry(
  options: CreateStorageProviderRegistryOptions = {},
): StorageProviderRegistry {
  const registry = createProviderRegistry<
    StorageProviderId,
    StorageProviderResolveConfig,
    ObjectStorageAdapter
  >({
    domain: 'storage',
  });

  if (options.includeBuiltins !== false) {
    for (const driver of BUILTIN_STORAGE_PROVIDER_IDS) {
      registry.register(driver, (config) => {
        const resolvedConfig = buildBuiltinStorageRuntimeConfig(driver, config);
        return createObjectStorageFromConfig(resolvedConfig, config.deps);
      });
    }
  }

  const resolve = (
    id: StorageProviderId,
    config: StorageProviderResolveConfig = {},
  ): ObjectStorageAdapter => {
    return registry.resolve(id, config);
  };

  const resolveFromEnv = (
    env: Readonly<Record<string, string | undefined>> = process.env,
    deps?: CreateObjectStorageDeps,
    envOptions?: ResolveObjectStorageEnvOptions,
  ): ObjectStorageAdapter => {
    const rawProvider = env.APP_PROVIDER_STORAGE?.trim() || env.OBJECT_STORAGE_DRIVER?.trim() || 'local';
    const providerId = normalizeStorageProviderId(rawProvider);
    if (!providerId) {
      throw new ProviderRegistryError(
        'INVALID_PROVIDER_ID',
        'storage',
        'Invalid storage provider identifier in APP_PROVIDER_STORAGE / OBJECT_STORAGE_DRIVER',
      );
    }
    return resolve(providerId, {
      env,
      ...(deps !== undefined ? { deps } : {}),
      ...(envOptions !== undefined ? { envOptions } : {}),
    });
  };

  return {
    domain: registry.domain,
    register: registry.register,
    unregister: registry.unregister,
    has: registry.has,
    listIds: registry.listIds,
    resolve,
    resolveFromEnv,
  };
}

export const defaultStorageProviderRegistry: StorageProviderRegistry =
  createStorageProviderRegistry({
    includeBuiltins: true,
  });

export function registerStorageProvider(
  providerId: StorageProviderId,
  factory: StorageProviderFactory,
): () => void {
  return defaultStorageProviderRegistry.register(providerId, factory);
}

export function unregisterStorageProvider(providerId: StorageProviderId): boolean {
  return defaultStorageProviderRegistry.unregister(providerId);
}
