import { z } from 'zod';
import { AUTH_PROVIDER_ID_PATTERN, type AuthProviderId, type PlatformRole } from '../auth.ts';
import type { BitableDataSourceMode } from '../bitable.ts';
import type { ControlPlaneDriver, ObjectStorageDriver } from '../control-plane.ts';
import { ERROR_CODES, type ApiErrorEnvelope, type ErrorCode } from '../errors.ts';

/**
 * Compile-time assignability assertion helper ensuring Zod-inferred types
 * remain strictly assignable to the canonical TypeScript contract interfaces.
 */
export type AssertAssignable<From, To> = [From] extends [To] ? true : never;
export type AssertTrue<T extends true> = T;

const ERROR_CODE_VALUES = Object.values(ERROR_CODES) as [ErrorCode, ...ErrorCode[]];

export const ErrorCodeSchema = z.enum(ERROR_CODE_VALUES);

export const ApiErrorActionSchema = z.enum([
  'PURGE_LOCAL_CACHE',
  'REAUTHENTICATE',
  'RELOAD_POLICY',
]);

export const ApiErrorEnvelopeSchema = z.object({
  ok: z.literal(false),
  code: ErrorCodeSchema,
  message: z.string(),
  action: ApiErrorActionSchema.optional(),
  policyRevision: z.number().int().optional(),
  permHash: z.string().optional(),
});

export const PlatformRoleSchema = z.enum(['platform_admin', 'platform_user']);

export const BitableDataSourceModeSchema = z.enum(['local-synthetic', 'feishu-bitable']);

export const ObjectStorageDriverSchema = z.enum(['local', 'memory', 's3', 'oss', 'tos']);

export const ControlPlaneDriverSchema = z.enum(['memory', 'file', 'postgres']);

export const AuthProviderIdSchema = z
  .string()
  .trim()
  .regex(AUTH_PROVIDER_ID_PATTERN, 'Invalid auth provider identifier');

const FORBIDDEN_PROTOTYPE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export const SafeRecordKeySchema = z
  .string()
  .refine((key) => !FORBIDDEN_PROTOTYPE_KEYS.has(key), {
    message: 'Object key is forbidden',
  });

export const ExternalIdentitiesMapSchema = z.record(SafeRecordKeySchema, z.string());

export const BilingualTextSchema = z.object({
  zh: z.string(),
  en: z.string(),
});

export function hasUnsafePrototypeKeys(value: unknown, depth = 0): boolean {
  if (depth > 32) {
    return true;
  }
  if (Array.isArray(value)) {
    return value.some((item) => hasUnsafePrototypeKeys(item, depth + 1));
  }
  if (value !== null && typeof value === 'object') {
    for (const key of Object.keys(value as Record<string, unknown>)) {
      if (FORBIDDEN_PROTOTYPE_KEYS.has(key)) {
        return true;
      }
      if (hasUnsafePrototypeKeys((value as Record<string, unknown>)[key], depth + 1)) {
        return true;
      }
    }
  }
  return false;
}

export const SafeJsonObjectSchema = z
  .record(SafeRecordKeySchema, z.unknown())
  .refine((val) => !hasUnsafePrototypeKeys(val), {
    message: 'Object contains forbidden prototype keys or exceeds maximum nesting depth',
  });

export type CommonSchemaTypeAssertions = [
  AssertTrue<AssertAssignable<z.infer<typeof ErrorCodeSchema>, ErrorCode>>,
  AssertTrue<AssertAssignable<z.infer<typeof ApiErrorEnvelopeSchema>, ApiErrorEnvelope>>,
  AssertTrue<AssertAssignable<z.infer<typeof PlatformRoleSchema>, PlatformRole>>,
  AssertTrue<AssertAssignable<z.infer<typeof BitableDataSourceModeSchema>, BitableDataSourceMode>>,
  AssertTrue<AssertAssignable<z.infer<typeof ObjectStorageDriverSchema>, ObjectStorageDriver>>,
  AssertTrue<AssertAssignable<z.infer<typeof ControlPlaneDriverSchema>, ControlPlaneDriver>>,
  AssertTrue<AssertAssignable<z.infer<typeof AuthProviderIdSchema>, AuthProviderId>>,
];
