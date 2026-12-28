import { sql } from 'drizzle-orm';
import {
  bigint,
  bigserial,
  boolean,
  check,
  index,
  jsonb,
  pgSchema,
  primaryKey,
  text,
  timestamp,
  varchar,
} from 'drizzle-orm/pg-core';
import { bytea, type CerbosPolicyRevisionAction } from './column-types.ts';

export const cerbosPoliciesSchema = pgSchema('cerbos_policies');

/**
 * Cerbos policy definitions stored in PostgreSQL (`0003_cerbos_and_control.sql`).
 */
export const cerbosPolicy = cerbosPoliciesSchema.table(
  'policy',
  {
    id: bigint('id', { mode: 'number' }).primaryKey(),
    policy_key: text('policy_key').notNull().unique(),
    domain_id: text('domain_id'),
    kind: varchar('kind', { length: 128 }).notNull(),
    name: varchar('name', { length: 1024 }).notNull(),
    version: varchar('version', { length: 128 }).notNull().default('default'),
    scope: varchar('scope', { length: 512 }).notNull().default(''),
    description: text('description').notNull().default(''),
    disabled: boolean('disabled').notNull().default(false),
    definition: bytea('definition').notNull(),
    definition_json: jsonb('definition_json').$type<Record<string, unknown>>(),
    updated_at: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index('idx_cerbos_policy_domain')
      .on(table.domain_id)
      .where(sql`${table.disabled} = FALSE`),
  ],
);

/**
 * Cerbos policy dependency/ancestor edge table (`0003_cerbos_and_control.sql`).
 */
export const cerbosPolicyAncestor = cerbosPoliciesSchema.table(
  'policy_ancestor',
  {
    policy_id: bigint('policy_id', { mode: 'number' })
      .notNull()
      .references(() => cerbosPolicy.id, { onDelete: 'cascade' }),
    ancestor_id: bigint('ancestor_id', { mode: 'number' }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.policy_id, table.ancestor_id] })],
);

/**
 * Append-only Cerbos policy revision audit history (`0003_cerbos_and_control.sql`).
 */
export const cerbosPolicyRevision = cerbosPoliciesSchema.table(
  'policy_revision',
  {
    revision_id: bigserial('revision_id', { mode: 'number' }).primaryKey(),
    action: text('action').$type<CerbosPolicyRevisionAction>().notNull(),
    id: bigint('id', { mode: 'number' }).notNull(),
    kind: varchar('kind', { length: 128 }),
    name: varchar('name', { length: 1024 }),
    version: varchar('version', { length: 128 }),
    scope: varchar('scope', { length: 512 }),
    description: text('description'),
    disabled: boolean('disabled'),
    definition: bytea('definition'),
    update_timestamp: timestamp('update_timestamp', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    check('policy_revision_action_check', sql`${table.action} IN ('INSERT', 'UPDATE', 'DELETE')`),
  ],
);

/**
 * Cerbos attribute JSON schema definitions (`0003_cerbos_and_control.sql`).
 */
export const cerbosAttrSchemaDefs = cerbosPoliciesSchema.table('attr_schema_defs', {
  id: varchar('id', { length: 255 }).primaryKey(),
  definition: jsonb('definition').$type<Record<string, unknown>>().notNull(),
});

export type CerbosPolicyRow = typeof cerbosPolicy.$inferSelect;
export type NewCerbosPolicyRow = typeof cerbosPolicy.$inferInsert;
export type CerbosPolicyAncestorRow = typeof cerbosPolicyAncestor.$inferSelect;
export type NewCerbosPolicyAncestorRow = typeof cerbosPolicyAncestor.$inferInsert;
export type CerbosPolicyRevisionRow = typeof cerbosPolicyRevision.$inferSelect;
export type NewCerbosPolicyRevisionRow = typeof cerbosPolicyRevision.$inferInsert;
export type CerbosAttrSchemaDefsRow = typeof cerbosAttrSchemaDefs.$inferSelect;
export type NewCerbosAttrSchemaDefsRow = typeof cerbosAttrSchemaDefs.$inferInsert;
