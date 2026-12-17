import {
  normalizeAuthProviderId,
  type AuthProviderId,
} from '@local-bi/contracts';
import type { AuthRuntimeConfig } from './config.ts';
import { createFeishuIdentityProvider } from './feishu-provider.ts';
import { createMockIdentityProvider } from './mock-provider.ts';
import { createOidcIdentityProvider } from './oidc-provider.ts';
import type { ServerIdentityOrgProvider } from './provider-types.ts';

export const BUILTIN_AUTH_PROVIDER_IDS: ReadonlySet<string> = new Set([
  'mock',
  'feishu',
  'oidc',
]);

export type AuthProviderFactory = (
  authConfig: AuthRuntimeConfig,
) => ServerIdentityOrgProvider;

export interface AuthProviderRegistry {
  register(providerId: AuthProviderId, factory: AuthProviderFactory): () => void;
  unregister(providerId: AuthProviderId): boolean;
  has(providerId: string): boolean;
  listProviderIds(): readonly AuthProviderId[];
  resolve(authConfig: AuthRuntimeConfig): ServerIdentityOrgProvider;
}

export function createAuthProviderRegistry(
  options: { readonly includeBuiltins?: boolean } = {},
): AuthProviderRegistry {
  const factories = new Map<string, AuthProviderFactory>();

  if (options.includeBuiltins !== false) {
    factories.set('mock', () => createMockIdentityProvider());
    factories.set('feishu', (authConfig) => {
      if (!authConfig.feishu) {
        throw new Error('AUTH_PROVIDER=feishu requires feishu auth configuration');
      }
      return createFeishuIdentityProvider(authConfig.feishu);
    });
    factories.set('oidc', (authConfig) => {
      if (!authConfig.oidc) {
        throw new Error('AUTH_PROVIDER=oidc requires oidc auth configuration');
      }
      return createOidcIdentityProvider(authConfig.oidc);
    });
  }

  return {
    register(providerId: AuthProviderId, factory: AuthProviderFactory): () => void {
      const normalized = normalizeAuthProviderId(providerId);
      if (!normalized) {
        throw new Error(`Invalid AuthProviderId "${String(providerId)}"`);
      }
      factories.set(normalized, factory);
      return () => {
        if (factories.get(normalized) === factory) {
          factories.delete(normalized);
        }
      };
    },

    unregister(providerId: AuthProviderId): boolean {
      const normalized = normalizeAuthProviderId(providerId);
      if (!normalized) {
        return false;
      }
      return factories.delete(normalized);
    },

    has(providerId: string): boolean {
      const normalized = normalizeAuthProviderId(providerId);
      return normalized !== null && factories.has(normalized);
    },

    listProviderIds(): readonly AuthProviderId[] {
      return Array.from(factories.keys());
    },

    resolve(authConfig: AuthRuntimeConfig): ServerIdentityOrgProvider {
      const normalized = normalizeAuthProviderId(authConfig.providerId);
      if (!normalized) {
        throw new Error(`Invalid AuthProviderId "${String(authConfig.providerId)}"`);
      }
      const factory = factories.get(normalized);
      if (!factory) {
        throw new Error(
          `Unsupported AUTH_PROVIDER "${normalized}": no provider factory is registered`,
        );
      }
      return factory(authConfig);
    },
  };
}

export const defaultAuthProviderRegistry: AuthProviderRegistry = createAuthProviderRegistry({
  includeBuiltins: true,
});

export function registerAuthProvider(
  providerId: AuthProviderId,
  factory: AuthProviderFactory,
): () => void {
  return defaultAuthProviderRegistry.register(providerId, factory);
}

export function unregisterAuthProvider(providerId: AuthProviderId): boolean {
  return defaultAuthProviderRegistry.unregister(providerId);
}
