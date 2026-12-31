import { z } from 'zod';

/**
 * Shared Core Collaboration & Entity Registry (`core.*`) contracts.
 *
 * Keeps shared relational domain entities as independent sources of truth while
 * providing polymorphic cross-entity links with point-in-time snapshots,
 * comments, object-storage attachments, and monotonic display sequences.
 */

/** Workspace boundary grouping domain entities, work items, and views (`core.workspaces`). */
export interface CoreWorkspace {
  readonly workspaceId: string;
  readonly domainId: string;
  readonly slug: string;
  readonly name: string;
  readonly status: 'active' | 'archived';
  readonly createdAt: string;
  readonly updatedAt: string;
}

export const CoreWorkspaceSchema = z.object({
  workspaceId: z.string().trim().min(1).max(128),
  domainId: z.string().trim().min(1).max(64),
  slug: z.string().trim().min(1).max(64),
  name: z.string().trim().min(1).max(256),
  status: z.enum(['active', 'archived']),
  createdAt: z.string(),
  updatedAt: z.string(),
});

/** Registry entry cataloging shared relational business entities (`core.entity_registry`). */
export interface CoreEntityRegistryEntry {
  readonly entityType: string;
  readonly domainId: string;
  readonly displayName: string;
  readonly tableName: string;
  readonly lockKeyPrefix: string;
  readonly optimisticLockColumn: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export const CoreEntityRegistryEntrySchema = z.object({
  entityType: z.string().trim().min(1).max(64),
  domainId: z.string().trim().min(1).max(64),
  displayName: z.string().trim().min(1).max(256),
  tableName: z.string().trim().min(1).max(128),
  lockKeyPrefix: z.string().trim().min(1).max(64),
  optimisticLockColumn: z.string().trim().min(1).max(64),
  createdAt: z.string(),
  updatedAt: z.string(),
});

/**
 * Cross-entity link preserving point-in-time reference context (`core.entity_links`).
 *
 * `snapshotJson` stores key target attributes at link creation time so closed
 * work items remain auditable even after the linked master entity changes.
 */
export interface CoreEntityLink {
  readonly linkId: string;
  readonly domainId: string;
  readonly sourceEntityType: string;
  readonly sourceEntityId: string;
  readonly targetEntityType: string;
  readonly targetEntityId: string;
  readonly relationType: string;
  readonly snapshotJson: Readonly<Record<string, unknown>>;
  readonly createdBy: string;
  readonly createdAt: string;
}

export const CoreEntityLinkSchema = z.object({
  linkId: z.string().trim().min(1).max(128),
  domainId: z.string().trim().min(1).max(64),
  sourceEntityType: z.string().trim().min(1).max(64),
  sourceEntityId: z.string().trim().min(1).max(128),
  targetEntityType: z.string().trim().min(1).max(64),
  targetEntityId: z.string().trim().min(1).max(128),
  relationType: z.string().trim().min(1).max(64),
  snapshotJson: z.record(z.string(), z.unknown()),
  createdBy: z.string().trim().min(1).max(128),
  createdAt: z.string(),
});

/** Polymorphic comment attached to any registered entity or work item (`core.comments`). */
export interface CoreComment {
  readonly commentId: string;
  readonly domainId: string;
  readonly entityType: string;
  readonly entityId: string;
  readonly authorPrincipalId: string;
  readonly body: string;
  readonly visibility: 'public' | 'internal';
  readonly createdAt: string;
  readonly updatedAt: string;
}

export const CoreCommentSchema = z.object({
  commentId: z.string().trim().min(1).max(128),
  domainId: z.string().trim().min(1).max(64),
  entityType: z.string().trim().min(1).max(64),
  entityId: z.string().trim().min(1).max(128),
  authorPrincipalId: z.string().trim().min(1).max(128),
  body: z.string().min(1).max(32_000),
  visibility: z.enum(['public', 'internal']),
  createdAt: z.string(),
  updatedAt: z.string(),
});

/** Object-storage-backed attachment metadata (`core.attachments`). */
export interface CoreAttachment {
  readonly attachmentId: string;
  readonly domainId: string;
  readonly entityType: string;
  readonly entityId: string;
  readonly storageKey: string;
  readonly fileName: string;
  readonly contentType: string;
  readonly sizeBytes: number;
  readonly sha256: string;
  readonly uploadedBy: string;
  readonly createdAt: string;
}

export const CoreAttachmentSchema = z.object({
  attachmentId: z.string().trim().min(1).max(128),
  domainId: z.string().trim().min(1).max(64),
  entityType: z.string().trim().min(1).max(64),
  entityId: z.string().trim().min(1).max(128),
  storageKey: z.string().trim().min(1).max(1024),
  fileName: z.string().trim().min(1).max(256),
  contentType: z.string().trim().min(1).max(128),
  sizeBytes: z.number().int().min(0),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  uploadedBy: z.string().trim().min(1).max(128),
  createdAt: z.string(),
});

/** Monotonic human-readable sequence counter (`core.entity_sequences`). */
export interface CoreEntitySequence {
  readonly domainId: string;
  readonly entityType: string;
  readonly prefix: string;
  readonly nextValue: number;
  readonly updatedAt: string;
}

export const CoreEntitySequenceSchema = z.object({
  domainId: z.string().trim().min(1).max(64),
  entityType: z.string().trim().min(1).max(64),
  prefix: z.string().trim().min(1).max(16),
  nextValue: z.number().int().min(1),
  updatedAt: z.string(),
});
