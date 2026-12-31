import { FileLockManager } from './file-provider.ts';
import { MemoryLockManager, type MemoryLockSharedState } from './memory-provider.ts';
import { PostgresLockManager } from './postgres-provider.ts';
import {
  assertLockTopologyCompatibility,
  resolveDeploymentTopology,
  type CreateLockManagerOptions,
  type LockManager,
  type LockTopologyScope,
} from './types.ts';

export type LockProviderFactory = (options: CreateLockManagerOptions) => LockManager;

interface RegisteredLockProvider {
  readonly driver: string;
  readonly topologyScope: LockTopologyScope;
  readonly factory: LockProviderFactory;
}

/**
 * Pluggable registry for lock/lease providers (`memory`, `file`, `postgres`, and
 * future custom drivers such as Redis, SQLite, or S3 conditional-put).
 */
export class LockProviderRegistry {
  private readonly providers = new Map<string, RegisteredLockProvider>();

  register(
    driver: string,
    topologyScope: LockTopologyScope,
    factory: LockProviderFactory,
  ): void {
    const normalized = driver.trim().toLowerCase();
    if (!normalized) {
      throw new Error('LockProviderRegistry driver name must be non-empty');
    }
    this.providers.set(normalized, {
      driver: normalized,
      topologyScope,
      factory,
    });
  }

  has(driver: string): boolean {
    return this.providers.has(driver.trim().toLowerCase());
  }

  getTopologyScope(driver: string): LockTopologyScope | null {
    return this.providers.get(driver.trim().toLowerCase())?.topologyScope ?? null;
  }

  listDrivers(): readonly string[] {
    return Array.from(this.providers.keys()).sort();
  }

  create(options: CreateLockManagerOptions = {}): LockManager {
    const requestedDriver = (
      options.driver ??
      (options.pgPool || options.pgExecutor
        ? 'postgres'
        : options.lockDir
          ? 'file'
          : 'memory')
    )
      .trim()
      .toLowerCase();

    const entry = this.providers.get(requestedDriver);
    if (!entry) {
      throw new Error(
        `Unknown lock provider driver "${requestedDriver}". Registered drivers: ${this.listDrivers().join(', ')}`,
      );
    }

    const deploymentTopology =
      options.deploymentTopology ?? resolveDeploymentTopology(options.env ?? process.env);

    // Fail closed before instantiating the provider if topology is incompatible.
    assertLockTopologyCompatibility(deploymentTopology, {
      driver: entry.driver,
      topologyScope: entry.topologyScope,
    });

    const manager = entry.factory(options);
    // Re-check against the instantiated provider's reported scope as defense in depth.
    assertLockTopologyCompatibility(deploymentTopology, manager);
    return manager;
  }
}

export function createDefaultLockProviderRegistry(): LockProviderRegistry {
  const registry = new LockProviderRegistry();

  registry.register('memory', 'single-process', (opts) => {
    return new MemoryLockManager({
      ...(opts.holderId ? { holderId: opts.holderId } : {}),
      ...(opts.defaultTtlMs !== undefined ? { defaultTtlMs: opts.defaultTtlMs } : {}),
      ...(opts.nowMs ? { nowMs: opts.nowMs } : {}),
      ...(opts.sharedMemoryState
        ? { sharedState: opts.sharedMemoryState as MemoryLockSharedState }
        : {}),
    });
  });

  registry.register('file', 'single-host', (opts) => {
    if (!opts.lockDir) {
      throw new Error('Lock driver "file" requires options.lockDir');
    }
    return new FileLockManager({
      lockDir: opts.lockDir,
      ...(opts.holderId ? { holderId: opts.holderId } : {}),
      ...(opts.defaultTtlMs !== undefined ? { defaultTtlMs: opts.defaultTtlMs } : {}),
      ...(opts.nowMs ? { nowMs: opts.nowMs } : {}),
    });
  });

  registry.register('postgres', 'multi-node', (opts) => {
    return new PostgresLockManager({
      ...(opts.pgPool ? { pool: opts.pgPool } : {}),
      ...(opts.pgExecutor ? { executor: opts.pgExecutor } : {}),
      ...(opts.holderId ? { holderId: opts.holderId } : {}),
      ...(opts.defaultTtlMs !== undefined ? { defaultTtlMs: opts.defaultTtlMs } : {}),
      ...(opts.nowMs ? { nowMs: opts.nowMs } : {}),
    });
  });

  return registry;
}

export const defaultLockProviderRegistry = createDefaultLockProviderRegistry();

export function createLockManager(
  options: CreateLockManagerOptions & { readonly registry?: LockProviderRegistry } = {},
): LockManager {
  const registry = options.registry ?? defaultLockProviderRegistry;
  return registry.create(options);
}
