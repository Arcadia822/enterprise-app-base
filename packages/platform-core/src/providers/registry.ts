import { normalizeProviderId } from '@local-bi/contracts';
import { redactConfigDiagnosticText } from '../config/enterprise-app-config.ts';

export type ProviderRegistryErrorCode =
  | 'INVALID_PROVIDER_ID'
  | 'INVALID_PROVIDER_FACTORY'
  | 'PROVIDER_ALREADY_REGISTERED'
  | 'PROVIDER_NOT_FOUND'
  | 'PROVIDER_FACTORY_INVALID_RESULT';

export class ProviderRegistryError extends Error {
  readonly code: ProviderRegistryErrorCode;
  readonly domain: string;
  readonly providerId?: string;

  constructor(
    code: ProviderRegistryErrorCode,
    domain: string,
    message: string,
    providerId?: string,
  ) {
    super(redactConfigDiagnosticText(message));
    this.name = 'ProviderRegistryError';
    this.code = code;
    this.domain = domain;
    if (providerId !== undefined) {
      this.providerId = providerId;
    }
  }
}

export type ProviderFactory<TConfig, TInstance> = (config: TConfig) => TInstance;

export interface ProviderRegisterOptions {
  /**
   * Whether registering an already-registered provider ID overwrites the existing factory.
   * Defaults to `true` to enable ergonomic 1-line provider swaps.
   */
  readonly overwrite?: boolean;
}

export interface ProviderRegistry<TId extends string, TConfig, TInstance> {
  readonly domain: string;
  register(
    id: TId,
    factory: ProviderFactory<TConfig, TInstance>,
    options?: ProviderRegisterOptions,
  ): () => void;
  unregister(id: TId): boolean;
  has(id: string): boolean;
  listIds(): readonly TId[];
  resolve(id: TId, config: TConfig): TInstance;
}

export interface CreateProviderRegistryOptions<TId extends string, TConfig, TInstance> {
  readonly domain: string;
  readonly initialFactories?: Readonly<Partial<Record<TId, ProviderFactory<TConfig, TInstance>>>>;
}

export function createProviderRegistry<TId extends string, TConfig, TInstance>(
  options: CreateProviderRegistryOptions<TId, TConfig, TInstance>,
): ProviderRegistry<TId, TConfig, TInstance> {
  const domain = options.domain.trim() || 'provider';
  const factories = new Map<TId, ProviderFactory<TConfig, TInstance>>();

  const requireValidId = (rawId: unknown): TId => {
    const normalized = normalizeProviderId(rawId);
    if (!normalized) {
      throw new ProviderRegistryError(
        'INVALID_PROVIDER_ID',
        domain,
        `Invalid ${domain} provider identifier: must match /^[a-z0-9][a-z0-9._-]{0,63}$/`,
      );
    }
    return normalized as TId;
  };

  const register = (
    id: TId,
    factory: ProviderFactory<TConfig, TInstance>,
    registerOptions: ProviderRegisterOptions = {},
  ): (() => void) => {
    const normalized = requireValidId(id);
    if (typeof factory !== 'function') {
      throw new ProviderRegistryError(
        'INVALID_PROVIDER_FACTORY',
        domain,
        `Invalid factory for ${domain} provider "${normalized}": expected a function`,
        normalized,
      );
    }
    if (registerOptions.overwrite === false && factories.has(normalized)) {
      throw new ProviderRegistryError(
        'PROVIDER_ALREADY_REGISTERED',
        domain,
        `${domain} provider "${normalized}" is already registered`,
        normalized,
      );
    }
    factories.set(normalized, factory);
    return () => {
      if (factories.get(normalized) === factory) {
        factories.delete(normalized);
      }
    };
  };

  if (options.initialFactories) {
    for (const [rawId, factory] of Object.entries(options.initialFactories)) {
      if (factory !== undefined) {
        register(rawId as TId, factory as ProviderFactory<TConfig, TInstance>, { overwrite: false });
      }
    }
  }

  return {
    domain,

    register,

    unregister(id: TId): boolean {
      const normalized = normalizeProviderId(id);
      if (!normalized) {
        return false;
      }
      return factories.delete(normalized as TId);
    },

    has(id: string): boolean {
      const normalized = normalizeProviderId(id);
      return normalized !== null && factories.has(normalized as TId);
    },

    listIds(): readonly TId[] {
      return Object.freeze(Array.from(factories.keys()));
    },

    resolve(id: TId, config: TConfig): TInstance {
      const normalized = requireValidId(id);
      const factory = factories.get(normalized);
      if (!factory) {
        const available = Array.from(factories.keys());
        const availableSuffix =
          available.length > 0 ? ` (registered: ${available.join(', ')})` : ' (none registered)';
        throw new ProviderRegistryError(
          'PROVIDER_NOT_FOUND',
          domain,
          `Unsupported ${domain} provider "${normalized}": no factory registered${availableSuffix}`,
          normalized,
        );
      }
      const instance = factory(config);
      if (instance === null || instance === undefined) {
        throw new ProviderRegistryError(
          'PROVIDER_FACTORY_INVALID_RESULT',
          domain,
          `${domain} provider factory "${normalized}" returned an empty instance`,
          normalized,
        );
      }
      return instance;
    },
  };
}
