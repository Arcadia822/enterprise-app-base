export * from './capabilities.ts';
export * from './identity-directory.ts';
export * from './collaboration.ts';
export * from './workflow.ts';
export * from './dynamic-registry.ts';

export type DataModelContextId =
  | 'auth'
  | 'directory'
  | 'control'
  | 'core'
  | 'workflow'
  | 'domain_oltp'
  | 'olap_projection';

export type DataModelSchemaStatus = 'landed' | 'partial' | 'planned';

export interface EnterpriseDataModelContextDescriptor {
  readonly id: DataModelContextId;
  readonly schemaNamespace: string;
  readonly dbRole: string;
  readonly status: DataModelSchemaStatus;
  readonly purpose: string;
  readonly existingSchemaFiles: readonly string[];
  readonly existingMigrationPaths: readonly string[];
  readonly plannedSchemas: readonly string[];
}

/**
 * Authoritative catalog mapping the 6 OLTP bounded contexts plus the read-only
 * OLAP projection layer to landed PostgreSQL schema files and planned schemas.
 *
 * Multi-workflow write consistency invariant:
 * Any workflow step mutating a shared domain entity MUST run inside one
 * PostgreSQL transaction under `withTransactionLock("entity:<type>:<id>")`
 * with `expected_version` optimistic locking, updating `workflow.work_items`,
 * the shared domain entity, `workflow.activities`, and `domain_oltp.event_outbox`
 * atomically.
 *
 * Deployment topology alignment:
 * - `single-node`: permits `memory` or `file` lock and control-plane drivers.
 * - `multi-replica`: requires `postgres` (`topologyScope: 'multi-node'`) for
 *   locks, control-plane state, outbox relays, and shared entity transactions.
 */
export const ENTERPRISE_DATA_MODEL_CONTEXTS: Readonly<
  Record<DataModelContextId, EnterpriseDataModelContextDescriptor>
> = Object.freeze({
  auth: {
    id: 'auth',
    schemaNamespace: 'auth.*',
    dbRole: 'app_control_rw',
    status: 'landed',
    purpose:
      'Authentication principals, sessions, OAuth/device flows, security epoch, and append-only audit log.',
    existingSchemaFiles: ['packages/platform-core/src/control-plane/schema/auth.schema.ts'],
    existingMigrationPaths: [
      'db/migrations/0001_extensions_and_schemas.sql',
      'db/migrations/0002_auth_and_org.sql',
      'db/migrations/0012_multi_replica_state_sync.sql',
      'db/migrations/0013_platform_events_and_leases.sql',
    ],
    plannedSchemas: [
      'auth.principals (decoupled principal with nullable person_id)',
      'auth.service_accounts',
      'auth.api_keys',
    ],
  },
  directory: {
    id: 'directory',
    schemaNamespace: 'directory.*',
    dbRole: 'app_control_rw',
    status: 'partial',
    purpose:
      'Optional HRIS/org directory separated from auth principals (persons, org units, memberships, groups, on-call).',
    existingSchemaFiles: ['packages/platform-core/src/control-plane/schema/auth.schema.ts'],
    existingMigrationPaths: [
      'db/migrations/0002_auth_and_org.sql',
      'db/migrations/0009_org_department_tenant_id.sql',
    ],
    plannedSchemas: [
      'directory.persons',
      'directory.org_units',
      'directory.person_org_memberships',
      'directory.groups',
      'directory.oncall_schedules',
    ],
  },
  control: {
    id: 'control',
    schemaNamespace: 'control.* / cerbos_policies.*',
    dbRole: 'app_control_rw',
    status: 'landed',
    purpose:
      'Control-plane policies, saved views, report routines, distributed leases, platform outbox, inbox, webhooks, and lake release pointers.',
    existingSchemaFiles: [
      'packages/platform-core/src/control-plane/schema/control.schema.ts',
      'packages/platform-core/src/control-plane/schema/cerbos.schema.ts',
    ],
    existingMigrationPaths: [
      'db/migrations/0003_cerbos_and_control.sql',
      'db/migrations/0005_lake_release_history.sql',
      'db/migrations/0006_permissions_policy.sql',
      'db/migrations/0007_saved_views.sql',
      'db/migrations/0008_report_routines.sql',
      'db/migrations/0011_report_schedule_leases.sql',
      'db/migrations/0013_platform_events_and_leases.sql',
    ],
    plannedSchemas: [],
  },
  core: {
    id: 'core',
    schemaNamespace: 'core.*',
    dbRole: 'app_domain_rw',
    status: 'planned',
    purpose:
      'Shared workspaces, entity registry, cross-entity links with point-in-time snapshots, comments, attachments, and sequences.',
    existingSchemaFiles: [],
    existingMigrationPaths: [],
    plannedSchemas: [
      'core.workspaces',
      'core.entity_registry',
      'core.entity_links',
      'core.comments',
      'core.attachments',
      'core.entity_sequences',
    ],
  },
  workflow: {
    id: 'workflow',
    schemaNamespace: 'workflow.*',
    dbRole: 'app_domain_rw',
    status: 'planned',
    purpose:
      'Four-object workflow and ticket meta-model: versioned definitions, work items, approval tasks, and transactional activities.',
    existingSchemaFiles: [],
    existingMigrationPaths: [],
    plannedSchemas: [
      'workflow.definitions',
      'workflow.work_items',
      'workflow.approval_tasks',
      'workflow.activities',
    ],
  },
  domain_oltp: {
    id: 'domain_oltp',
    schemaNamespace: 'domain_oltp.* / domain_<id>.*',
    dbRole: 'app_domain_rw',
    status: 'landed',
    purpose:
      'Isolated domain OLTP storage: schema-less EntityTripleStore, domain relational master entities, and domain transactional event outbox.',
    existingSchemaFiles: ['packages/platform-core/src/control-plane/schema/domain-oltp.schema.ts'],
    existingMigrationPaths: [
      'db/domain-migrations/0001_domain_triples.sql',
      'db/domain-migrations/0002_domain_triples_grants.sql',
      'db/domain-migrations/0003_domain_event_outbox.sql',
    ],
    plannedSchemas: [
      'domain_<id>.* (domain-specific relational master entities with version column)',
    ],
  },
  olap_projection: {
    id: 'olap_projection',
    schemaNamespace: 'Parquet lakehouse projection',
    dbRole: 'bi_analytics_ro / etl_writer',
    status: 'landed',
    purpose:
      'Read-only immutable Parquet projections published by dlt ETL and queried via @local-bi/data-core engines.',
    existingSchemaFiles: ['packages/contracts/src/data-engine.ts'],
    existingMigrationPaths: ['db/migrations/0005_lake_release_history.sql'],
    plannedSchemas: [],
  },
});
