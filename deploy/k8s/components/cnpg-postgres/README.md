# CNPG 3-Instance HA PostgreSQL Component

Opt-in Kustomize `Component` providing a 3-instance CloudNativePG (`postgresql.cnpg.io/v1`) PostgreSQL 16.16 HA cluster with local-path storage, required per-node anti-affinity, quorum synchronous replication (`dataDurability: preferred`), and CNPG-native `PodDisruptionBudget` management (`enablePDB: true`).

## Enabling in an Overlay

```yaml
apiVersion: kustomize.config.k8s.io/v1beta1
kind: Kustomization

resources:
  - ../prod

components:
  - ../../components/cnpg-postgres

patches:
  - target:
      group: postgresql.cnpg.io
      version: v1
      kind: Cluster
      name: app-base-pg
    patch: |-
      - op: replace
        path: /spec/imageName
        value: registry.example.internal/cloudnative-pg/postgresql:16.16-minimal-bookworm
      - op: replace
        path: /spec/bootstrap/initdb/database
        value: app_base_prod
```

## Services & Cutover from Legacy Single-Node Postgres

CNPG automatically creates three Services for `app-base-pg`:
- `app-base-pg-rw.<namespace>.svc.cluster.local:5432` (always routes to the active primary)
- `app-base-pg-ro.<namespace>.svc.cluster.local:5432` (read-only replicas)
- `app-base-pg-r.<namespace>.svc.cluster.local:5432` (all ready instances)

When migrating from a legacy single-node StatefulSet (for example, Alpine `postgres:16-alpine` on musl to Debian Bookworm glibc):
1. Use **logical** `pg_dump --format=custom` + `pg_restore` (never physical `pg_basebackup` across musl/glibc).
2. Point application/admin/ETL Secrets (`CONTROL_PLANE_PG_URL`, `DATABASE_URL`, `CONTROL_PLANE_ADMIN_PG_URL`, `MIGRATION_DATABASE_URL`) to `app-base-pg-rw.<namespace>.svc.cluster.local:5432`.
3. Optionally create an `ExternalName` Service alias for legacy hostnames after retiring the old `ClusterIP` Service and scaling down the legacy StatefulSet.
4. Do **not** add a manual `PodDisruptionBudget` targeting CNPG pods: `spec.enablePDB: true` instructs CNPG to manage its own primary and non-primary PDBs cleanly.
