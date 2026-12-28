import { normalizeProviderId, type AuthProviderId } from '@local-bi/contracts';
import type { AuthRuntimeConfig } from '../auth/config.ts';
import { createFeishuIdentityProvider } from '../auth/feishu-provider.ts';
import {
  createMockIdentityProvider,
  type MockProviderOptions,
} from '../auth/mock-provider.ts';
import { createOidcIdentityProvider } from '../auth/oidc-provider.ts';
import type { AuthProviderRegistry } from '../auth/provider-registry.ts';
import type { ServerIdentityOrgProvider } from '../auth/provider-types.ts';
import {
  createProviderRegistry,
  type ProviderFactory,
  type ProviderRegistry,
} from './registry.ts';

export type SsoProviderResolveConfig = Omit<AuthRuntimeConfig, 'providerId'> & {
  readonly providerId?: AuthProviderId;
  readonly mockOptions?: MockProviderOptions;
};

export type SsoProviderFactory = ProviderFactory<
  SsoProviderResolveConfig,
  ServerIdentityOrgProvider
>;

export interface SsoProviderRegistry
  extends ProviderRegistry<AuthProviderId, SsoProviderResolveConfig, ServerIdentityOrgProvider> {
  resolveFromAuthConfig(
    authConfig: AuthRuntimeConfig,
    mockOptions?: MockProviderOptions,
  ): ServerIdentityOrgProvider;
  toAuthProviderRegistry(): AuthProviderRegistry;
}

export interface CreateSsoProviderRegistryOptions {
  readonly includeBuiltins?: boolean;
}

export function createSsoProviderRegistry(
  options: CreateSsoProviderRegistryOptions = {},
): SsoProviderRegistry {
  const registry = createProviderRegistry<
    AuthProviderId,
    SsoProviderResolveConfig,
    ServerIdentityOrgProvider
  >({
    domain: 'sso',
  });

  if (options.includeBuiltins !== false) {
    registry.register('mock', (config) => createMockIdentityProvider(config.mockOptions));
    registry.register('feishu', (config) => {
      if (!config.feishu) {
        throw new Error('AUTH_PROVIDER=feishu requires feishu auth configuration');
      }
      return createFeishuIdentityProvider(config.feishu);
    });
    registry.register('oidc', (config) => {
      if (!config.oidc) {
        throw new Error('AUTH_PROVIDER=oidc requires oidc auth configuration');
      }
      return createOidcIdentityProvider(config.oidc);
    });
  }

  const resolve = (
    id: AuthProviderId,
    config: SsoProviderResolveConfig,
  ): ServerIdentityOrgProvider => {
    const normalizedId = (normalizeProviderId(id) ?? id) as AuthProviderId;
    const normalizedConfig: SsoProviderResolveConfig = {
      ...config,
      providerId: normalizedId,
    };
    return registry.resolve(id, normalizedConfig);
  };

  const resolveFromAuthConfig = (
    authConfig: AuthRuntimeConfig,
    mockOptions?: MockProviderOptions,
  ): ServerIdentityOrgProvider => {
    return resolve(
      authConfig.providerId,
      mockOptions !== undefined ? { ...authConfig, mockOptions } : authConfig,
    );
  };

  const toAuthProviderRegistry = (): AuthProviderRegistry => ({
    register(providerId, factory) {
      return registry.register(providerId, (config) =>
        factory({
          ...config,
          providerId: config.providerId ?? providerId,
        } as AuthRuntimeConfig),
      );
    },
    unregister(providerId) {
      return registry.unregister(providerId);
    },
    has(providerId) {
      return registry.has(providerId);
    },
    listProviderIds() {
      return registry.listIds();
    },
    resolve(authConfig) {
      return resolveFromAuthConfig(authConfig);
    },
  });

  return {
    domain: registry.domain,
    register: registry.register,
    unregister: registry.unregister,
    has: registry.has,
    listIds: registry.listIds,
    resolve,
    resolveFromAuthConfig,
    toAuthProviderRegistry,
  };
}

export const defaultSsoProviderRegistry: SsoProviderRegistry = createSsoProviderRegistry({
  includeBuiltins: true,
});

export function registerSsoProvider(
  providerId: AuthProviderId,
  factory: SsoProviderFactory,
): () => void {
  return defaultSsoProviderRegistry.register(providerId, factory);
}

export function unregisterSsoProvider(providerId: AuthProviderId): boolean {
  return defaultSsoProviderRegistry.unregister(providerId);
}
