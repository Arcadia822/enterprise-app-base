import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgSchema,
  primaryKey,
  text,
  timestamp,
} from 'drizzle-orm/pg-core';
import type { EntityTripleObjectType, EventOutboxStatusValue } from './column-types.ts';

export const domainOltpSchema = pgSchema('domain_oltp');

/**
 * Schema-less Domain OLTP triple-store (`db/domain-migrations/0001_domain_triples.sql`).
 * Strictly isolated from platform control/auth/cerbos schemas via least-privilege `app_domain_rw`.
 */
export const entityTriples = domainOltpSchema.table(
  'entity_triples',
  {
    domain_id: text('domain_id').notNull(),
    entity_type: text('entity_type').notNull(),
    subject_id: text('subject_id').notNull(),
    predicate: text('predicate').notNull(),
    object_type: text('object_type').$type<EntityTripleObjectType>().notNull(),
    object_text: text('object_text'),
    object_num: doublePrecision('object_num'),
    object_bool: boolean('object_bool'),
    object_json: jsonb('object_json').$type<unknown>(),
    object_ref: text('object_ref'),
    version: integer('version').notNull().default(1),
    created_at: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updated_at: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    updated_by: text('updated_by').notNull().default(''),
  },
  (table) => [
    primaryKey({
      columns: [table.domain_id, table.entity_type, table.subject_id, table.predicate],
    }),
    index('idx_entity_triples_domain_entity_pred_text')
      .on(table.domain_id, table.entity_type, table.predicate, table.object_text)
      .where(sql`${table.object_text} IS NOT NULL`),
    index('idx_entity_triples_domain_entity_pred_num')
      .on(table.domain_id, table.entity_type, table.predicate, table.object_num)
      .where(sql`${table.object_num} IS NOT NULL`),
    index('idx_entity_triples_domain_entity_pred_ref')
      .on(table.domain_id, table.entity_type, table.predicate, table.object_ref)
      .where(sql`${table.object_ref} IS NOT NULL`),
    index('idx_entity_triples_domain_entity_updated').on(
      table.domain_id,
      table.entity_type,
      table.updated_at.desc(),
    ),
    index('idx_entity_triples_domain_entity_subject').on(
      table.domain_id,
      table.entity_type,
      table.subject_id,
    ),
    check('entity_triples_domain_id_check', sql`${table.domain_id} ~ '^[a-z][a-z0-9_-]{0,63}$'`),
    check(
      'entity_triples_entity_type_check',
      sql`${table.entity_type} ~ '^[a-z][a-z0-9_-]{0,63}$'`,
    ),
    check(
      'entity_triples_subject_id_check',
      sql`char_length(btrim(${table.subject_id})) BETWEEN 1 AND 128`,
    ),
    check('entity_triples_predicate_check', sql`${table.predicate} ~ '^[a-z][a-z0-9_]{0,63}$'`),
    check(
      'entity_triples_object_type_check',
      sql`${table.object_type} IN ('text', 'num', 'bool', 'json', 'ref')`,
    ),
    check('entity_triples_version_check', sql`${table.version} >= 1`),
    check(
      'entity_triples_check',
      sql`(
        (${table.object_type} = 'text' AND ${table.object_text} IS NOT NULL AND ${table.object_num} IS NULL AND ${table.object_bool} IS NULL AND ${table.object_json} IS NULL AND ${table.object_ref} IS NULL)
        OR (${table.object_type} = 'num' AND ${table.object_num} IS NOT NULL AND ${table.object_text} IS NULL AND ${table.object_bool} IS NULL AND ${table.object_json} IS NULL AND ${table.object_ref} IS NULL)
        OR (${table.object_type} = 'bool' AND ${table.object_bool} IS NOT NULL AND ${table.object_text} IS NULL AND ${table.object_num} IS NULL AND ${table.object_json} IS NULL AND ${table.object_ref} IS NULL)
        OR (${table.object_type} = 'json' AND ${table.object_json} IS NOT NULL AND ${table.object_text} IS NULL AND ${table.object_num} IS NULL AND ${table.object_bool} IS NULL AND ${table.object_ref} IS NULL)
        OR (${table.object_type} = 'ref' AND ${table.object_ref} IS NOT NULL AND ${table.object_text} IS NULL AND ${table.object_num} IS NULL AND ${table.object_bool} IS NULL AND ${table.object_json} IS NULL)
      )`,
    ),
  ],
);

export type EntityTripleRow = typeof entityTriples.$inferSelect;
export type NewEntityTripleRow = typeof entityTriples.$inferInsert;

/**
 * Domain OLTP transactional event outbox (`db/domain-migrations/0003_domain_event_outbox.sql`).
 * Strictly isolated in `domain_oltp`, writable exclusively by `app_domain_rw`.
 */
export const domainEventOutbox = domainOltpSchema.table(
  'event_outbox',
  {
    outbox_id: text('outbox_id').primaryKey(),
    event_id: text('event_id').notNull().unique(),
    domain_id: text('domain_id').notNull(),
    event_type: text('event_type').notNull(),
    source: text('source').notNull(),
    aggregate_type: text('aggregate_type'),
    aggregate_id: text('aggregate_id'),
    actor_user_id: text('actor_user_id'),
    payload_json: jsonb('payload_json')
      .$type<Record<string, unknown>>()
      .notNull()
      .default(sql`'{}'::jsonb`),
    metadata_json: jsonb('metadata_json')
      .$type<Record<string, unknown>>()
      .notNull()
      .default(sql`'{}'::jsonb`),
    status: text('status').$type<EventOutboxStatusValue>().notNull().default('pending'),
    attempts: integer('attempts').notNull().default(0),
    max_attempts: integer('max_attempts').notNull().default(5),
    next_attempt_at: timestamp('next_attempt_at', { withTimezone: true }).notNull().defaultNow(),
    locked_at: timestamp('locked_at', { withTimezone: true }),
    locked_by: text('locked_by'),
    last_error: text('last_error'),
    occurred_at: timestamp('occurred_at', { withTimezone: true }).notNull().defaultNow(),
    created_at: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    dispatched_at: timestamp('dispatched_at', { withTimezone: true }),
  },
  (table) => [
    index('idx_domain_oltp_event_outbox_status_next_attempt').on(
      table.status,
      table.next_attempt_at.asc(),
    ),
    index('idx_domain_oltp_event_outbox_domain_created').on(
      table.domain_id,
      table.created_at.desc(),
    ),
    check(
      'domain_event_outbox_status_check',
      sql`${table.status} IN ('pending', 'processing', 'dispatched', 'dead_letter')`,
    ),
    check('domain_event_outbox_attempts_check', sql`${table.attempts} >= 0`),
    check('domain_event_outbox_max_attempts_check', sql`${table.max_attempts} >= 1`),
  ],
);

export type DomainEventOutboxRow = typeof domainEventOutbox.$inferSelect;
export type NewDomainEventOutboxRow = typeof domainEventOutbox.$inferInsert;
