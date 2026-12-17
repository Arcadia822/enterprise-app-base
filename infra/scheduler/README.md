# Declarative Daily Batch & Report Push Scheduler (`19:00 Asia/Shanghai`)

This directory contains **declarative-only** scheduler manifests for the daily ETL batch and targeted report delivery cadence (`1900`, `Asia/Shanghai`, UTC+8).

> **Important**: Never install host `cron` entries or `systemd` units automatically from this repository. All files here are declarative templates for cluster or operator deployment.

## Window & Schedule Overview

| Job | Schedule | Timezone | Command | Purpose |
|---|---|---|---|---|
| `bi-daily-batch` | `0 19 * * *` | `Asia/Shanghai` | `python3 -m pipeline.cli daily-run` | Run daily ingestion, quality gates, publish immutable lake release, optional post-cutover 3-tier slice warmup (`--warmup`), archive, and immediately dispatch targeted reports upon cutover. |
| `bi-daily-report-push` | `15 19 * * *` | `Asia/Shanghai` | `python3 -m pipeline.cli push-report` | Idempotent catch-up/retry sweep for archived daily reports within `19:00–19:59` (`skipped_duplicate=true` when already delivered). |

Canonical machine-readable configuration is stored in [`schedule-config.json`](./schedule-config.json).

## Daily 19:00 Execution & Pre-Warming Timeline (`Asia/Shanghai`)

1. **`19:00` (`bi-daily-batch`)**: Runs `daily-run`, enforces Gates 1–4 + domain gates, publishes immutable versioned artifacts, atomically swaps the active release pointer, and dispatches targeted reports immediately upon cutover.
2. **Post-Cutover 3-Tier Slice Pre-Warming (`19:00+`)**: When `--warmup` is enabled on `daily-run` (or invoked separately via `python3 -m pipeline.cli warmup-slices`), executes strict Tier 1 → Tier 2 → Tier 3 signed `/slices/v=<version>/<domain>/<artifact>` warmup requests bounded by `max_concurrency`, skipping non-edge-cacheable slices by default and recording idempotent receipts at `_scheduler/warmup/<domain_id>/<data_version>.json`. Partial warmup failures emit a `SLICE_WARMUP_PARTIAL_FAILURE` warning alert without rolling back the valid promoted release pointer.
3. **`19:15` (`bi-daily-report-push`)**: Idempotent retry/catch-up sweep that retries any failed report targets (or no-ops with `skipped_duplicate=true` when `daily-run` already dispatched all targets).

## Kubernetes CronJobs

- [`k8s-cronjob-daily-batch.yaml`](./k8s-cronjob-daily-batch.yaml) (`0 19 * * *`, `timeZone: "Asia/Shanghai"`, `concurrencyPolicy: Forbid`)
- [`k8s-cronjob-report-push.yaml`](./k8s-cronjob-report-push.yaml) (`15 19 * * *`, `timeZone: "Asia/Shanghai"`, `concurrencyPolicy: Forbid`)

Apply to a Kubernetes cluster (requires Kubernetes 1.27+ for GA `spec.timeZone`):

```bash
kubectl apply -f infra/scheduler/k8s-cronjob-daily-batch.yaml
kubectl apply -f infra/scheduler/k8s-cronjob-report-push.yaml
```

Provide runtime credentials via a Kubernetes `Secret` (`bi-pipeline-secrets`, e.g., synced from 1Password) and non-secret configuration via `ConfigMap` (`bi-pipeline-config`). Never embed plaintext tokens or webhook secrets in YAML manifests.

## Local Dry-Run Preview

Preview the schedule plan and pipeline execution without writing to disk or calling delivery endpoints:

```bash
PYTHONPATH=packages/feishu-bitable/src:services/etl-core/src:services/pipeline/src:. \
  python3 -m pipeline.cli schedule-plan --biz-date 2026-12-10

PYTHONPATH=packages/feishu-bitable/src:services/etl-core/src:services/pipeline/src:. \
  python3 -m pipeline.cli daily-run --biz-date 2026-12-10 --dry-run
```

## Optional Systemd Timer Templates (Reference Only)

For single-host deployments managed by an operator, adapt the templates below into `/etc/systemd/system/` manually (do not commit host-specific paths or secrets):

### `bi-daily-batch.service` & `bi-daily-batch.timer`

```ini
# /etc/systemd/system/bi-daily-batch.service (reference template)
[Unit]
Description=Daily BI ETL Batch (19:00 Asia/Shanghai)
After=network-online.target

[Service]
Type=oneshot
WorkingDirectory=/opt/local-bi
EnvironmentFile=/etc/local-bi/scheduler.env
Environment=PYTHONPATH=packages/feishu-bitable/src:services/etl-core/src:services/pipeline/src:.
ExecStart=/usr/bin/python3 -m pipeline.cli daily-run

# /etc/systemd/system/bi-daily-batch.timer (reference template)
[Unit]
Description=Run Daily BI ETL Batch at 19:00 Asia/Shanghai

[Timer]
OnCalendar=*-*-* 19:00:00 Asia/Shanghai
Persistent=true

[Install]
WantedBy=timers.target
```

### `bi-daily-report-push.service` & `bi-daily-report-push.timer`

```ini
# /etc/systemd/system/bi-daily-report-push.service (reference template)
[Unit]
Description=Daily BI Report Push Retry Sweep (19:15 Asia/Shanghai)
After=network-online.target bi-daily-batch.service

[Service]
Type=oneshot
WorkingDirectory=/opt/local-bi
EnvironmentFile=/etc/local-bi/scheduler.env
Environment=PYTHONPATH=packages/feishu-bitable/src:services/etl-core/src:services/pipeline/src:.
ExecStart=/usr/bin/python3 -m pipeline.cli push-report

# /etc/systemd/system/bi-daily-report-push.timer (reference template)
[Unit]
Description=Run Daily BI Report Push Retry Sweep at 19:15 Asia/Shanghai

[Timer]
OnCalendar=*-*-* 19:15:00 Asia/Shanghai
Persistent=true

[Install]
WantedBy=timers.target
```
