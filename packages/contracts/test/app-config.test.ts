import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  assertValidEnterpriseAppConfig,
  BUILTIN_NOTIFICATION_PROVIDER_IDS,
  BUILTIN_STORAGE_PROVIDER_IDS,
  DEFAULT_ENTERPRISE_APP_FEATURE_FLAGS,
  DEFAULT_ENTERPRISE_APP_PROVIDERS_CONFIG,
  ENTERPRISE_APP_ENVS,
  ENTERPRISE_APP_FEATURE_FLAG_NAMES,
  isValidDomainId,
  isValidEnterpriseAppEnv,
  isValidNotificationProviderId,
  isValidProviderId,
  isValidStorageProviderId,
  normalizeEnterpriseAppEnv,
  normalizeNotificationProviderId,
  normalizeProviderId,
  normalizeStorageProviderId,
  toDomainShellFeatures,
  validateEnterpriseAppConfig,
  type EnterpriseAppConfig,
} from '../src/index.ts';

function createValidConfig(
  overrides: Partial<EnterpriseAppConfig> = {},
): EnterpriseAppConfig {
  return {
    domainId: 'template-demo',
    env: 'development',
    features: { ...DEFAULT_ENTERPRISE_APP_FEATURE_FLAGS },
    providers: { ...DEFAULT_ENTERPRISE_APP_PROVIDERS_CONFIG },
    ...overrides,
  };
}

describe('EnterpriseAppConfig contracts', () => {
  test('default feature flags and provider defaults are immutable and complete', () => {
    assert.deepEqual(ENTERPRISE_APP_FEATURE_FLAG_NAMES, [
      'ai',
      'permissions',
      'reports',
      'savedViews',
      'analytics',
      'orgDirectory',
      'dcdn',
      'privacyMask',
      'notifications',
    ]);
    assert.deepEqual(DEFAULT_ENTERPRISE_APP_FEATURE_FLAGS, {
      ai: true,
      permissions: true,
      reports: true,
      savedViews: true,
      analytics: true,
      orgDirectory: true,
      dcdn: false,
      privacyMask: false,
      notifications: false,
    });
    assert.deepEqual(DEFAULT_ENTERPRISE_APP_PROVIDERS_CONFIG, {
      sso: 'mock',
      storage: 'local',
      notifications: 'noop',
    });
    assert.deepEqual(BUILTIN_STORAGE_PROVIDER_IDS, ['local', 'memory', 's3', 'oss', 'tos']);
    assert.deepEqual(BUILTIN_NOTIFICATION_PROVIDER_IDS, [
      'noop',
      'console',
      'smtp',
      'resend',
      'webhook',
      'feishu',
    ]);
    assert.deepEqual(ENTERPRISE_APP_ENVS, ['development', 'preview', 'production', 'test']);
    assert.equal(Object.isFrozen(DEFAULT_ENTERPRISE_APP_FEATURE_FLAGS), true);
    assert.equal(Object.isFrozen(DEFAULT_ENTERPRISE_APP_PROVIDERS_CONFIG), true);
  });

  test('environment normalization and validation handle aliases and reject unknown values', () => {
    assert.equal(isValidEnterpriseAppEnv('development'), true);
    assert.equal(isValidEnterpriseAppEnv('preview'), true);
    assert.equal(isValidEnterpriseAppEnv('production'), true);
    assert.equal(isValidEnterpriseAppEnv('test'), true);
    assert.equal(isValidEnterpriseAppEnv('staging'), false);

    assert.equal(normalizeEnterpriseAppEnv('  DEV '), 'development');
    assert.equal(normalizeEnterpriseAppEnv('PROD'), 'production');
    assert.equal(normalizeEnterpriseAppEnv('Preview'), 'preview');
    assert.equal(normalizeEnterpriseAppEnv('test'), 'test');
    assert.equal(normalizeEnterpriseAppEnv('staging'), null);
    assert.equal(normalizeEnterpriseAppEnv(123), null);
  });

  test('provider ID and domain ID validators reject prototype pollution keys and unsafe characters', () => {
    assert.equal(isValidDomainId('template-demo'), true);
    assert.equal(isValidDomainId('crm-oltp'), true);
    assert.equal(isValidDomainId('A'), false);
    assert.equal(isValidDomainId('UPPER'), false);
    assert.equal(isValidDomainId('../evil'), false);
    assert.equal(isValidDomainId('constructor'), false);
    assert.equal(isValidDomainId('prototype'), false);
    assert.equal(isValidDomainId('__proto__'), false);

    assert.equal(isValidProviderId('mock'), true);
    assert.equal(isValidProviderId('custom_provider-1.0'), true);
    assert.equal(isValidProviderId('__proto__'), false);
    assert.equal(isValidProviderId('constructor'), false);
    assert.equal(isValidProviderId('prototype'), false);
    assert.equal(isValidProviderId('UPPER'), false);
    assert.equal(isValidProviderId('bad space'), false);

    assert.equal(normalizeProviderId('  OIDC  '), 'oidc');
    assert.equal(normalizeProviderId('__PROTO__'), null);
    assert.equal(normalizeProviderId('constructor'), null);
    assert.equal(normalizeProviderId('prototype'), null);
    assert.equal(normalizeProviderId(''), null);

    assert.equal(isValidStorageProviderId('gcs'), true);
    assert.equal(normalizeStorageProviderId('  S3 '), 's3');
    assert.equal(isValidNotificationProviderId('ses'), true);
    assert.equal(normalizeNotificationProviderId('  Resend '), 'resend');
  });

  test('validateEnterpriseAppConfig accepts valid configs including custom provider IDs', () => {
    const config = createValidConfig({
      domainId: 'crm-oltp',
      env: 'production',
      features: {
        ...DEFAULT_ENTERPRISE_APP_FEATURE_FLAGS,
        analytics: false,
        notifications: true,
        dcdn: true,
      },
      providers: {
        sso: 'okta',
        storage: 'gcs',
        notifications: 'ses',
      },
    });
    const result = validateEnterpriseAppConfig(config);
    assert.equal(result.ok, true);
    assert.deepEqual(result.issues, []);
    assert.doesNotThrow(() => assertValidEnterpriseAppConfig(config));
  });

  test('validateEnterpriseAppConfig fails closed on invalid structure, domainId, env, flags, and providers', () => {
    const nonObject = validateEnterpriseAppConfig(null);
    assert.equal(nonObject.ok, false);
    assert.equal(nonObject.issues[0]?.code, 'INVALID_TYPE');

    const badConfig = {
      domainId: 'Bad_Domain!',
      env: 'staging',
      features: {
        ...DEFAULT_ENTERPRISE_APP_FEATURE_FLAGS,
        ai: 'yes',
        dcdn: undefined,
      },
      providers: {
        sso: 'constructor',
        storage: '../etc',
        notifications: 'UPPERCASE',
      },
    };
    const result = validateEnterpriseAppConfig(badConfig);
    assert.equal(result.ok, false);
    const paths = new Set(result.issues.map((i) => i.path));
    assert.equal(paths.has('domainId'), true);
    assert.equal(paths.has('env'), true);
    assert.equal(paths.has('features.ai'), true);
    assert.equal(paths.has('features.dcdn'), true);
    assert.equal(paths.has('providers.sso'), true);
    assert.equal(paths.has('providers.storage'), true);
    assert.equal(paths.has('providers.notifications'), true);

    assert.throws(() => assertValidEnterpriseAppConfig(badConfig), /Invalid EnterpriseAppConfig/);
  });

  test('toDomainShellFeatures projects AppShell-relevant flags cleanly', () => {
    const shellFeatures = toDomainShellFeatures({
      ...DEFAULT_ENTERPRISE_APP_FEATURE_FLAGS,
      ai: false,
      permissions: true,
      privacyMask: true,
    });
    assert.deepEqual(shellFeatures, {
      aiEnabled: false,
      permissions: true,
      privacyMask: true,
    });
  });
});
