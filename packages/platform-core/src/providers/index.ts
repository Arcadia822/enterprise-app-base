import type { EnterpriseAppConfig } from '@local-bi/contracts';
import {
  createNotificationProviderRegistry,
  type NotificationProviderRegistry,
} from './notification-provider-registry.ts';
import {
  createSsoProviderRegistry,
  type SsoProviderRegistry,
} from './sso-provider-registry.ts';
import {
  createStorageProviderRegistry,
  type StorageProviderRegistry,
} from './storage-provider-registry.ts';

export * from './registry.ts';
export * from './sso-provider-registry.ts';
export * from './storage-provider-registry.ts';
export * from './notification-provider-registry.ts';

export interface EnterpriseProviderRegistries {
  readonly sso: SsoProviderRegistry;
  readonly storage: StorageProviderRegistry;
  readonly notifications: NotificationProviderRegistry;
}

export interface CreateEnterpriseProviderRegistriesOptions {
  readonly includeBuiltins?: boolean;
}

export function createEnterpriseProviderRegistries(
  options: CreateEnterpriseProviderRegistriesOptions = {},
): EnterpriseProviderRegistries {
  return Object.freeze({
    sso: createSsoProviderRegistry(options),
    storage: createStorageProviderRegistry(options),
    notifications: createNotificationProviderRegistry(options),
  });
}

export interface EnterpriseProviderReadinessIssue {
  readonly slot: 'sso' | 'storage' | 'notifications';
  readonly providerId: string;
  readonly message: string;
}

export function validateAppConfigProvidersRegistered(
  appConfig: EnterpriseAppConfig,
  registries: EnterpriseProviderRegistries,
): readonly EnterpriseProviderReadinessIssue[] {
  const issues: EnterpriseProviderReadinessIssue[] = [];
  if (!registries.sso.has(appConfig.providers.sso)) {
    issues.push({
      slot: 'sso',
      providerId: appConfig.providers.sso,
      message: `SSO provider "${appConfig.providers.sso}" is not registered`,
    });
  }
  if (!registries.storage.has(appConfig.providers.storage)) {
    issues.push({
      slot: 'storage',
      providerId: appConfig.providers.storage,
      message: `Storage provider "${appConfig.providers.storage}" is not registered`,
    });
  }
  if (!registries.notifications.has(appConfig.providers.notifications)) {
    issues.push({
      slot: 'notifications',
      providerId: appConfig.providers.notifications,
      message: `Notifications provider "${appConfig.providers.notifications}" is not registered`,
    });
  }
  return issues;
}
