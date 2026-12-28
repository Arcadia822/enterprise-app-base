# Local Isomorphic Docker Dev Stack (`PG16 + SeaweedFS S3`)

This directory holds non-secret local-dev-only configuration for the optional root `docker-compose.yml` stack:

- `postgres` (`postgres:16-alpine`) on `127.0.0.1:5432` (`app_base`)
- `seaweedfs` (`chrislusf/seaweedfs`) S3-compatible gateway on `127.0.0.1:8333`
- `seaweedfs-init` one-shot job creating default bucket `app-base-local`

## Zero-Docker Default Preserved

Default development (`CONTROL_PLANE_DRIVER=memory|file` and `OBJECT_STORAGE_DRIVER=local`) works with **zero Docker dependency**. You can run `pnpm run dev:seed` directly without Docker to populate `.local-lake/`.

## Quickstart (Opt-In Docker Stack)

```bash
pnpm run dev:stack:up
pnpm run dev:db:migrate
pnpm run dev:seed -- --driver postgres --storage s3
```

Then point `.env` (gitignored, mode `0600`) at the local least-privilege roles and SeaweedFS S3 endpoint (see commented examples in `.env.example`).
