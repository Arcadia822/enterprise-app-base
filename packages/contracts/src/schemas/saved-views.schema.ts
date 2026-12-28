import { z } from 'zod';
import type {
  SavedViewDeleteResponse,
  SavedViewRecord,
  SavedViewReorderRequest,
  SavedViewReorderResponse,
  SavedViewsListResponse,
  SavedViewUpsertResponse,
  UpsertSavedViewInput,
} from '../control-plane.ts';
import {
  SafeJsonObjectSchema,
  type AssertAssignable,
  type AssertTrue,
} from './common.schema.ts';

export const SAVED_VIEW_ID_PATTERN = /^[a-zA-Z0-9._:-]{1,128}$/;
export const SAVED_VIEW_SCOPE_PATTERN = /^[a-zA-Z0-9._:/-]{1,128}$/;
export const SAVED_VIEW_MAX_NAME_LENGTH = 120;
export const SAVED_VIEW_MAX_REORDER_IDS = 500;

const RESERVED_SAVED_VIEW_IDS = new Set(['reorder', '__proto__', 'constructor', 'prototype']);

export const SavedViewIdSchema = z
  .string()
  .trim()
  .regex(SAVED_VIEW_ID_PATTERN, 'Invalid saved view ID')
  .refine((val) => !RESERVED_SAVED_VIEW_IDS.has(val), 'Reserved saved view ID');

export const SavedViewScopeSchema = z
  .string()
  .trim()
  .regex(SAVED_VIEW_SCOPE_PATTERN, 'Invalid saved view scope');

export const SavedViewListQuerySchema = z.object({
  scope: SavedViewScopeSchema.optional(),
  domainId: z.string().trim().max(128).optional(),
});

export const SavedViewDeleteQuerySchema = z.object({
  domainId: z.string().trim().max(128).optional(),
});

export const SavedViewIdParamsSchema = z.object({
  id: SavedViewIdSchema,
});

export const SavedViewRecordSchema = z.object({
  id: z.string(),
  domainId: z.string().optional(),
  userId: z.string(),
  scope: z.string(),
  name: z.string(),
  config: z.record(z.string(), z.unknown()),
  orderIndex: z.number().int().min(0),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export const UpsertSavedViewBodySchema = z.object({
  scope: SavedViewScopeSchema,
  name: z.string().trim().min(1).max(SAVED_VIEW_MAX_NAME_LENGTH),
  config: SafeJsonObjectSchema,
  orderIndex: z.number().int().min(0).max(1_000_000).optional(),
  domainId: z.string().trim().max(128).optional(),
});

export const UpsertSavedViewInputSchema = z.object({
  id: SavedViewIdSchema,
  domainId: z.string().trim().min(1).max(128).optional(),
  userId: z.string().min(1),
  scope: SavedViewScopeSchema,
  name: z.string().trim().min(1).max(SAVED_VIEW_MAX_NAME_LENGTH),
  config: SafeJsonObjectSchema,
  orderIndex: z.number().int().min(0).max(1_000_000).optional(),
});

export const SavedViewReorderRequestSchema = z.object({
  scope: SavedViewScopeSchema,
  orderedIds: z
    .array(SavedViewIdSchema)
    .max(SAVED_VIEW_MAX_REORDER_IDS)
    .refine((ids) => new Set(ids).size === ids.length, 'orderedIds must not contain duplicates'),
  domainId: z.string().trim().max(128).optional(),
});

export const SavedViewsListResponseSchema = z.object({
  ok: z.literal(true),
  views: z.array(SavedViewRecordSchema),
});

export const SavedViewUpsertResponseSchema = z.object({
  ok: z.literal(true),
  view: SavedViewRecordSchema,
});

export const SavedViewDeleteResponseSchema = z.object({
  ok: z.literal(true),
  id: z.string(),
});

export const SavedViewReorderResponseSchema = z.object({
  ok: z.literal(true),
  scope: z.string(),
  views: z.array(SavedViewRecordSchema),
});

export type SavedViewsSchemaTypeAssertions = [
  AssertTrue<AssertAssignable<z.infer<typeof SavedViewRecordSchema>, SavedViewRecord>>,
  AssertTrue<AssertAssignable<z.infer<typeof UpsertSavedViewInputSchema>, UpsertSavedViewInput>>,
  AssertTrue<
    AssertAssignable<z.infer<typeof SavedViewReorderRequestSchema>, SavedViewReorderRequest>
  >,
  AssertTrue<AssertAssignable<z.infer<typeof SavedViewsListResponseSchema>, SavedViewsListResponse>>,
  AssertTrue<
    AssertAssignable<z.infer<typeof SavedViewUpsertResponseSchema>, SavedViewUpsertResponse>
  >,
  AssertTrue<
    AssertAssignable<z.infer<typeof SavedViewDeleteResponseSchema>, SavedViewDeleteResponse>
  >,
  AssertTrue<
    AssertAssignable<z.infer<typeof SavedViewReorderResponseSchema>, SavedViewReorderResponse>
  >,
];
