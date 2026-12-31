"""Optional CLI plugin for daily batch scheduling & report push (`schedule-plan`, `daily-run`, `push-report`)."""

from __future__ import annotations

import argparse
import contextlib
import os
import time
from collections.abc import Callable
from dataclasses import asdict
from pathlib import Path
from typing import Any, Mapping

from local_bi_etl_core import (
    DEFAULT_EDGE_SIGNATURE_TTL_SECONDS,
    AuthConfigurationError,
    DailyBatchOrchestrator,
    FileSchedulerStore,
    ObjectStorageAdapter,
    ReportDeliveryError,
    ScheduleWindowConfig,
    SchedulerLockConflictError,
    ThreeTierWarmupOrchestrator,
    build_schedule_plan,
    pointer_record_to_json_dict,
)

from ..observability import emit_etl_observability, resolve_runtime_env
from .org_reconcile import (
    default_org_snapshot_path,
    extract_reconcile_error,
    extract_reconcile_report,
    run_org_reconciliation,
)


class DailySchedulerPlugin:
    plugin_id = "daily-scheduler"
    commands = ("schedule-plan", "daily-run", "push-report")

    def register_subparsers(
        self,
        subparsers: Any,
        helpers: Mapping[str, Any],
    ) -> None:
        add_source_arguments = helpers["add_source_arguments"]
        add_schedule_window_arguments = helpers["add_schedule_window_arguments"]
        add_delivery_arguments = helpers["add_delivery_arguments"]
        add_incremental_arguments = helpers["add_incremental_arguments"]
        valid_storage_drivers = helpers["valid_storage_drivers"]
        valid_artifact_formats = helpers["valid_artifact_formats"]
        valid_parquet_compressions = helpers["valid_parquet_compressions"]
        default_artifact_format = helpers["default_artifact_format"]
        default_parquet_compression = helpers["default_parquet_compression"]

        p_plan = subparsers.add_parser(
            "schedule-plan",
            help="只读计算并校验指定业务日与调度窗口计划（默认 19:00 Asia/Shanghai，可配置）",
        )
        p_plan.add_argument("--domain", dest="sub_domain", default=None, help="目标业务域 ID")
        p_plan.add_argument("--lake-root", dest="sub_lake_root", default=None, help="湖仓根目录")
        add_schedule_window_arguments(p_plan)

        p_daily = subparsers.add_parser(
            "daily-run",
            help="按单写入锁与幂等台账执行每日定时跑批编排、质量闸门发布及定向报告推送",
        )
        p_daily.add_argument("--domain", dest="sub_domain", default=None, help="目标业务域 ID")
        p_daily.add_argument("--lake-root", dest="sub_lake_root", default=None, help="湖仓根目录")
        add_source_arguments(p_daily)
        add_schedule_window_arguments(p_daily)
        add_incremental_arguments(p_daily)
        p_daily.add_argument(
            "--version",
            default=None,
            help="显式指定数据版本号（默认按业务日与时间戳生成）",
        )
        p_daily.add_argument(
            "--dry-run",
            action="store_true",
            help="仅演练校验，零磁盘写入、零锁定、零外部推送/告警",
        )
        p_daily.add_argument(
            "--force",
            action="store_true",
            help="强制重跑并重新发布/推送已成功的 (domain, biz_date, window) 批次",
        )
        p_daily.add_argument(
            "--no-promote",
            action="store_true",
            help="仅上传并校验不可变版本，不切换控制面活跃发布指针",
        )
        p_daily.add_argument(
            "--no-push-reports",
            action="store_true",
            help="仅执行跑批与报告归档，暂不推送报告（供 push-report 使用）",
        )
        p_daily.add_argument(
            "--storage-driver",
            default=None,
            choices=valid_storage_drivers,
            help="对象存储后端（local/memory/s3/oss/tos，默认取 OBJECT_STORAGE_DRIVER）",
        )
        p_daily.add_argument(
            "--format",
            dest="artifact_format",
            default=default_artifact_format(),
            choices=valid_artifact_formats,
            help="湖仓切片输出格式（both/parquet/json，默认取 LAKE_ARTIFACT_FORMAT 或 both）",
        )
        p_daily.add_argument(
            "--compression",
            dest="parquet_compression",
            default=default_parquet_compression(),
            choices=valid_parquet_compressions,
            help="Parquet 页面压缩方式（默认取 LAKE_PARQUET_COMPRESSION 或 gzip；支持 gzip 或 uncompressed）",
        )
        p_daily.add_argument("--org-reconcile", action="store_true", help="跑批前执行组织目录全量对账钩子")
        p_daily.add_argument(
            "--org-provider",
            default=os.environ.get("AUTH_PROVIDER", "mock"),
            help="组织目录同步提供方（mock 或 feishu）",
        )
        p_daily.add_argument(
            "--org-snapshot",
            default=None,
            help="组织目录快照路径（默认 <lake-root>/_platform/org-directory.json）",
        )
        p_daily.add_argument("--force-circuit-override", action="store_true", help="强制覆盖批量离职熔断保护")
        p_daily.add_argument("--max-deactivation-ratio", type=float, default=None, help="批量离职熔断比例阈值")
        p_daily.add_argument("--min-baseline", type=int, default=None, help="触发熔断校验的最小基线人数")
        p_daily.add_argument("--batch-id", default=None, help="可选批次审计 ID")
        p_daily.add_argument(
            "--gate3-max-drop-ratio",
            type=float,
            default=None,
            help="Gate 3 行数跌落容忍比例阈值（默认取 ETL_GATE3_MAX_DROP_RATIO 或 0.20）",
        )
        p_daily.add_argument(
            "--gate3-max-spike-multiplier",
            type=float,
            default=None,
            help="Gate 3 行数激增倍数阈值（默认取 ETL_GATE3_MAX_SPIKE_MULTIPLIER 或 3.0）",
        )
        p_daily.add_argument(
            "--alert-webhook-url",
            default=None,
            help="飞书自定义机器人告警 Webhook URL（默认取 ETL_ALERT_WEBHOOK_URL）",
        )
        p_daily.add_argument(
            "--alert-webhook-secret",
            default=None,
            help="飞书自定义机器人告警 Webhook 签名密钥（默认取 ETL_ALERT_WEBHOOK_SECRET）",
        )
        add_delivery_arguments(p_daily)
        p_daily.add_argument(
            "--warmup",
            action="store_true",
            help="指针原子切换成功后执行三层边缘切片预热",
        )
        p_daily.add_argument(
            "--warmup-base-url",
            default=None,
            help="三层切片预热边缘基准 URL（默认取 DCDN_WARMUP_BASE_URL）",
        )
        p_daily.add_argument(
            "--warmup-regions",
            default=None,
            help="边缘区域逗号分隔列表（默认取 DCDN_WARMUP_REGIONS 或 default）",
        )
        p_daily.add_argument(
            "--warmup-concurrency",
            type=int,
            default=4,
            help="单层预热最大并发数（默认 4）",
        )
        p_daily.add_argument(
            "--warmup-path-style",
            default="version_prefix",
            choices=("version_prefix", "domain_first"),
            help="签名切片路径风格（version_prefix 或 domain_first）",
        )
        p_daily.add_argument(
            "--allow-insecure-http",
            action="store_true",
            help="允许非回环地址使用 http:// 执行预热（默认仅允许 https:// 与本地回环）",
        )

        p_push = subparsers.add_parser(
            "push-report",
            help="基于已成功跑批归档的日报执行定向报告推送或失败重试",
        )
        p_push.add_argument("--domain", dest="sub_domain", default=None, help="目标业务域 ID")
        p_push.add_argument("--lake-root", dest="sub_lake_root", default=None, help="湖仓根目录")
        add_schedule_window_arguments(p_push)
        p_push.add_argument("--version", default=None, help="可选指定报告数据版本号（默认取台账记录版本）")
        p_push.add_argument("--dry-run", action="store_true", help="仅预览推送卡片与目标，零外部发送、零台账修改")
        p_push.add_argument("--force", action="store_true", help="强制重推已发送的目标")
        p_push.add_argument(
            "--target",
            dest="targets",
            action="append",
            default=None,
            help="仅推送指定 target_key（可重复传入）",
        )
        p_push.add_argument(
            "--alert-webhook-url",
            default=None,
            help="飞书自定义机器人告警 Webhook URL（默认取 ETL_ALERT_WEBHOOK_URL）",
        )
        p_push.add_argument(
            "--alert-webhook-secret",
            default=None,
            help="飞书自定义机器人告警 Webhook 签名密钥（默认取 ETL_ALERT_WEBHOOK_SECRET）",
        )
        add_delivery_arguments(p_push)

    def handle(
        self,
        command: str,
        args: argparse.Namespace,
        ctx: Mapping[str, Any],
    ) -> int | None:
        if command == "schedule-plan":
            return self._handle_schedule_plan(args, ctx)
        if command == "daily-run":
            return self._handle_daily_run(args, ctx)
        if command == "push-report":
            return self._handle_push_report(args, ctx)
        return None

    def _handle_schedule_plan(
        self,
        args: argparse.Namespace,
        ctx: Mapping[str, Any],
    ) -> int:
        print_json = ctx["print_json"]
        sanitize_error = ctx["sanitize_error_message"]
        resolve_biz_date_and_window = ctx["resolve_biz_date_and_window"]
        domain_id: str = ctx["domain_id"]

        try:
            clean_domain, eff_biz_date, window_spec = resolve_biz_date_and_window(
                domain_id=domain_id,
                biz_date=args.biz_date,
                window_id=args.window,
                batch_start=args.batch_start,
                report_dispatch=args.report_dispatch,
            )
            plan = build_schedule_plan(
                domain_id=clean_domain,
                biz_date=eff_biz_date,
                window=window_spec,
                schedule_config=ScheduleWindowConfig.from_env(),
            )
        except ValueError as exc:
            print_json(
                {
                    "ok": False,
                    "command": "schedule-plan",
                    "error": sanitize_error(str(exc)),
                }
            )
            return 1
        print_json(
            {
                "ok": True,
                "command": "schedule-plan",
                "plan": asdict(plan),
                "window": asdict(window_spec),
            }
        )
        return 0

    def _handle_daily_run(
        self,
        args: argparse.Namespace,
        ctx: Mapping[str, Any],
    ) -> int:
        domain_id: str = ctx["domain_id"]
        lake_root: Path = ctx["lake_root"]
        print_json = ctx["print_json"]
        sanitize_error = ctx["sanitize_error_message"]
        collect_cli_secrets = ctx["collect_cli_secrets"]
        resolve_biz_date_and_window = ctx["resolve_biz_date_and_window"]
        resolve_lock_ttl_seconds = ctx["resolve_lock_ttl_seconds"]
        resolve_incremental_cli_args = ctx["resolve_incremental_cli_args"]
        resolve_domain_pack = ctx["resolve_domain_pack"]
        prepare_source_inputs = ctx["prepare_source_inputs"]
        resolve_storage_and_pointer_store = ctx["resolve_storage_and_pointer_store"]
        extract_storage_secrets = ctx["extract_storage_secrets"]
        parse_artifact_formats = ctx["parse_artifact_formats"]
        build_drift_config = ctx["build_drift_config"]
        build_effective_alert_notifier = ctx["build_effective_alert_notifier"]
        resolve_delivery_adapter = ctx["resolve_delivery_adapter"]
        parse_bool_env = ctx["parse_bool_env"]
        build_warmup_config_for_cli = ctx["build_warmup_config_for_cli"]
        build_cli_target_resolver = ctx["build_cli_target_resolver"]
        default_omit_deprecated = ctx["default_omit_deprecated_legacy_artifacts"]
        sanitize_receipt_list = ctx["sanitize_receipt_list"]
        sanitize_alert_list = ctx["sanitize_alert_list"]
        lake_publish_errors = ctx["lake_publish_errors"]
        source_extract_errors = ctx["source_extract_errors"]

        daily_started_at = time.monotonic()
        runtime_env = resolve_runtime_env()
        all_extra_secrets = collect_cli_secrets(args)
        try:
            clean_domain, eff_biz_date, window_spec = resolve_biz_date_and_window(
                domain_id=domain_id,
                biz_date=args.biz_date,
                window_id=args.window,
                batch_start=args.batch_start,
                report_dispatch=args.report_dispatch,
            )
            lock_ttl_seconds = resolve_lock_ttl_seconds(args.lock_ttl_seconds)
            incremental_kwargs = resolve_incremental_cli_args(args)
            pack = resolve_domain_pack(clean_domain)
        except ValueError as exc:
            sanitized_err = sanitize_error(str(exc), extra_secrets=all_extra_secrets)
            print_json(
                {
                    "ok": False,
                    "command": "daily-run",
                    **({"env": runtime_env} if runtime_env else {}),
                    "stage": "schedule-config",
                    "error": sanitized_err,
                }
            )
            emit_etl_observability(
                command="daily-run",
                domain_id=domain_id,
                ok=False,
                gates_passed=False,
                dry_run=bool(args.dry_run),
                duration_seconds=time.monotonic() - daily_started_at,
                error_message=sanitized_err,
            )
            return 1

        with contextlib.ExitStack() as source_stack:
            prepared = prepare_source_inputs(
                command="daily-run",
                domain_id=clean_domain,
                args=args,
                pack=pack,
                http_transport=ctx.get("http_transport"),
                source_stack=source_stack,
            )
            if prepared is None:
                return 1
            (
                source_mode,
                effective_is_synthetic,
                source_dir,
                source_adapter,
                bindings_path,
                app_token,
            ) = prepared

            storage: ObjectStorageAdapter | None = None
            try:
                storage, cp_store = resolve_storage_and_pointer_store(
                    lake_root=lake_root,
                    storage_driver=getattr(args, "storage_driver", None),
                    object_storage=ctx.get("object_storage"),
                    pointer_store=ctx.get("pointer_store"),
                    http_transport=ctx.get("http_transport"),
                )
                all_extra_secrets = (*all_extra_secrets, *extract_storage_secrets(storage))
                artifact_formats = parse_artifact_formats(getattr(args, "artifact_format", None))
                drift_config = build_drift_config(args)
                effective_notifier = build_effective_alert_notifier(
                    alert_notifier=ctx.get("alert_notifier"),
                    alert_webhook_url=args.alert_webhook_url,
                    alert_webhook_secret=args.alert_webhook_secret,
                    http_transport=ctx.get("http_transport"),
                )
                effective_delivery_adapter, eff_report_url, eff_report_secret = (
                    resolve_delivery_adapter(
                        report_delivery_adapter=ctx.get("report_delivery_adapter"),
                        delivery_mode=args.delivery_mode,
                        report_webhook_url=args.report_webhook_url,
                        report_webhook_secret=args.report_webhook_secret,
                        dry_run=bool(args.dry_run),
                        push_reports=not bool(args.no_push_reports),
                        http_transport=ctx.get("http_transport"),
                    )
                )
                scheduler_store = FileSchedulerStore(
                    lake_root,
                    lock_ttl_seconds=lock_ttl_seconds,
                )
                warmup_orchestrator: ThreeTierWarmupOrchestrator | None = None
                warmup_enabled = bool(args.warmup) or parse_bool_env(
                    "DCDN_WARMUP_ENABLED", default=False
                )
                if warmup_enabled:
                    warmup_cfg, warmup_secrets = build_warmup_config_for_cli(
                        base_url=args.warmup_base_url,
                        edge_regions=args.warmup_regions,
                        max_concurrency=args.warmup_concurrency,
                        max_retries=2,
                        path_style=args.warmup_path_style,
                        http_method="GET",
                        security_epoch=None,
                        signature_ttl=DEFAULT_EDGE_SIGNATURE_TTL_SECONDS,
                        edge_only=True,
                        allow_insecure_http=bool(args.allow_insecure_http),
                        dry_run=bool(args.dry_run),
                        explicit_signing_key=ctx.get("warmup_signing_key"),
                    )
                    all_extra_secrets = (*all_extra_secrets, *warmup_secrets)
                    warmup_orchestrator = ThreeTierWarmupOrchestrator(
                        pack,
                        warmup_cfg,
                        transport=ctx.get("warmup_transport"),
                        lake_root=lake_root,
                    )
            except (*lake_publish_errors, AuthConfigurationError, ReportDeliveryError) as exc:
                sanitized_err = sanitize_error(str(exc), extra_secrets=all_extra_secrets)
                print_json(
                    {
                        "ok": False,
                        "command": "daily-run",
                        **({"env": runtime_env} if runtime_env else {}),
                        "stage": "scheduler-config",
                        "error": sanitized_err,
                    }
                )
                emit_etl_observability(
                    command="daily-run",
                    domain_id=clean_domain,
                    ok=False,
                    gates_passed=False,
                    dry_run=bool(args.dry_run),
                    duration_seconds=time.monotonic() - daily_started_at,
                    error_message=sanitized_err,
                )
                return 1

            effective_daily_org_snapshot_path = (
                Path(args.org_snapshot).resolve()
                if args.org_snapshot
                else default_org_snapshot_path(lake_root)
            )
            org_reconcile_fn: Callable[[], tuple[bool, dict[str, Any]]] | None = None
            if args.org_reconcile:
                snapshot_path = effective_daily_org_snapshot_path

                def _do_org_reconcile() -> tuple[bool, dict[str, Any]]:
                    ok_rec, payload_rec = run_org_reconciliation(
                        provider=args.org_provider,
                        snapshot_path=snapshot_path,
                        dry_run=bool(args.dry_run),
                        force_circuit_override=bool(args.force_circuit_override),
                        max_deactivation_ratio=args.max_deactivation_ratio,
                        min_baseline=args.min_baseline,
                        runner=ctx.get("org_sync_runner"),
                    )
                    report_obj = extract_reconcile_report(payload_rec)
                    if not ok_rec:
                        details: dict[str, Any] = {
                            "provider": args.org_provider,
                            "snapshot_path": str(snapshot_path),
                            "error": extract_reconcile_error(payload_rec, report_obj),
                        }
                        if report_obj is not None:
                            details["report"] = report_obj
                        return False, details
                    return True, {
                        "provider": args.org_provider,
                        "snapshot_path": str(snapshot_path),
                        "report": report_obj if report_obj is not None else payload_rec,
                    }

                org_reconcile_fn = _do_org_reconcile

            target_resolver = build_cli_target_resolver(
                pack,
                report_webhook_url=args.report_webhook_url,
                report_webhook_secret=args.report_webhook_secret,
                eff_report_url=eff_report_url,
                eff_report_secret=eff_report_secret,
            )

            orchestrator = DailyBatchOrchestrator(
                pack,
                lake_root=lake_root,
                scheduler_store=scheduler_store,
                storage=storage,
                pointer_store=cp_store,
                alert_notifier=effective_notifier,
                delivery_adapter=effective_delivery_adapter,
                drift_config=drift_config,
                warmup_orchestrator=warmup_orchestrator,
            )
            try:
                result = orchestrator.run_daily(
                    biz_date=eff_biz_date,
                    window_id=window_spec.window_id,
                    source_mode=source_mode,
                    source_dir=source_dir,
                    source_adapter=source_adapter,
                    bindings_path=bindings_path,
                    app_token=app_token,
                    is_synthetic=effective_is_synthetic,
                    data_version=args.version,
                    dry_run=bool(args.dry_run),
                    force=bool(args.force),
                    promote=not bool(args.no_promote),
                    push_reports=not bool(args.no_push_reports),
                    artifact_formats=artifact_formats,
                    parquet_compression=args.parquet_compression,
                    omit_deprecated_legacy_artifacts=default_omit_deprecated(),
                    org_reconcile_fn=org_reconcile_fn,
                    target_resolver=target_resolver,
                    batch_id=args.batch_id,
                    org_snapshot_path=effective_daily_org_snapshot_path,
                    **incremental_kwargs,
                )
            except SchedulerLockConflictError as exc:
                sanitized_err = sanitize_error(str(exc), extra_secrets=all_extra_secrets)
                print_json(
                    {
                        "ok": False,
                        "command": "daily-run",
                        **({"env": runtime_env} if runtime_env else {}),
                        "stage": "scheduler-lock",
                        "error": sanitized_err,
                    }
                )
                emit_etl_observability(
                    command="daily-run",
                    domain_id=clean_domain,
                    ok=False,
                    gates_passed=False,
                    dry_run=bool(args.dry_run),
                    duration_seconds=time.monotonic() - daily_started_at,
                    error_message=sanitized_err,
                )
                return 1
            except (*lake_publish_errors, *source_extract_errors, ReportDeliveryError) as exc:
                sanitized_err = sanitize_error(str(exc), extra_secrets=all_extra_secrets)
                print_json(
                    {
                        "ok": False,
                        "command": "daily-run",
                        **({"env": runtime_env} if runtime_env else {}),
                        "stage": "daily-run",
                        "error": sanitized_err,
                    }
                )
                emit_etl_observability(
                    command="daily-run",
                    domain_id=clean_domain,
                    ok=False,
                    gates_passed=False,
                    dry_run=bool(args.dry_run),
                    duration_seconds=time.monotonic() - daily_started_at,
                    error_message=sanitized_err,
                )
                return 1

            run_report = result.pipeline_report
            if run_report is not None:
                gates_passed = bool(run_report.gates_passed)
                batch_id_val = run_report.batch_id
                eff_is_synthetic_out = bool(run_report.is_synthetic)
                eff_source_mode_out = run_report.source_mode
                pointer_val = run_report.pointer
            else:
                batch_id_val = (
                    result.ledger_record.batch_id
                    if result.ledger_record is not None
                    else args.batch_id
                )
                eff_is_synthetic_out = effective_is_synthetic
                eff_source_mode_out = source_mode
                if (
                    result.skipped_duplicate
                    and result.ledger_record is not None
                    and result.ledger_record.status == "SUCCEEDED"
                ):
                    gates_passed = True
                elif result.blocked_stage is not None or result.status in ("BLOCKED", "FAILED"):
                    gates_passed = False
                else:
                    gates_passed = bool(result.ok)
                cp_ptr = cp_store.get_release_pointer(clean_domain)
                pointer_val = pointer_record_to_json_dict(cp_ptr) if cp_ptr is not None else None

            out_payload: dict[str, Any] = {
                "ok": bool(result.ok),
                "command": "daily-run",
                **({"env": runtime_env} if runtime_env else {}),
                "domain_id": result.domain_id,
                "biz_date": result.biz_date,
                "window_id": result.window_id,
                "run_id": result.run_id,
                "batch_id": batch_id_val,
                "data_version": result.data_version,
                "active_version": result.active_version_after,
                "retained_version": result.retained_version,
                "fallback_to_retained": result.fallback_to_retained,
                "dry_run": result.dry_run,
                "force": bool(args.force),
                "skipped_duplicate": result.skipped_duplicate,
                "gates_passed": gates_passed,
                "blocked_stage": result.blocked_stage,
                "is_synthetic": eff_is_synthetic_out,
                "source_mode": eff_source_mode_out,
                "reports_dispatched": result.reports_dispatched,
                "report_targets_sent": list(result.report_targets_sent),
                "report_targets_failed": list(result.report_targets_failed),
                "deliveries": sanitize_receipt_list(result.receipts, all_extra_secrets),
                "alerts": sanitize_alert_list(result.alerts, all_extra_secrets),
                "pointer": pointer_val,
            }
            if result.warmup_receipt is not None:
                out_payload["warmup"] = result.warmup_receipt.to_dict()
            if run_report is not None and run_report.incremental_summary is not None:
                out_payload["incremental_state"] = run_report.incremental_summary.to_dict()
            if run_report is not None and run_report.partitions_manifest is not None:
                out_payload["partitions_manifest"] = run_report.partitions_manifest
            if result.error:
                out_payload["error"] = sanitize_error(
                    result.error,
                    extra_secrets=all_extra_secrets,
                )
            print_json(out_payload)
            emit_etl_observability(
                command="daily-run",
                domain_id=result.domain_id,
                ok=bool(result.ok),
                gates_passed=gates_passed,
                dry_run=bool(result.dry_run),
                duration_seconds=time.monotonic() - daily_started_at,
                error_message=out_payload.get("error"),
            )
            return 0 if result.ok else 1

    def _handle_push_report(
        self,
        args: argparse.Namespace,
        ctx: Mapping[str, Any],
    ) -> int:
        domain_id: str = ctx["domain_id"]
        lake_root: Path = ctx["lake_root"]
        print_json = ctx["print_json"]
        sanitize_error = ctx["sanitize_error_message"]
        collect_cli_secrets = ctx["collect_cli_secrets"]
        resolve_biz_date_and_window = ctx["resolve_biz_date_and_window"]
        resolve_lock_ttl_seconds = ctx["resolve_lock_ttl_seconds"]
        resolve_domain_pack = ctx["resolve_domain_pack"]
        build_effective_alert_notifier = ctx["build_effective_alert_notifier"]
        resolve_delivery_adapter = ctx["resolve_delivery_adapter"]
        build_cli_target_resolver = ctx["build_cli_target_resolver"]
        sanitize_receipt_list = ctx["sanitize_receipt_list"]
        sanitize_alert_list = ctx["sanitize_alert_list"]

        all_extra_secrets = collect_cli_secrets(args, storage=ctx.get("object_storage"))
        try:
            clean_domain, eff_biz_date, window_spec = resolve_biz_date_and_window(
                domain_id=domain_id,
                biz_date=args.biz_date,
                window_id=args.window,
                batch_start=args.batch_start,
                report_dispatch=args.report_dispatch,
            )
            lock_ttl_seconds = resolve_lock_ttl_seconds(args.lock_ttl_seconds)
            pack = resolve_domain_pack(clean_domain)
            effective_notifier = build_effective_alert_notifier(
                alert_notifier=ctx.get("alert_notifier"),
                alert_webhook_url=args.alert_webhook_url,
                alert_webhook_secret=args.alert_webhook_secret,
                http_transport=ctx.get("http_transport"),
            )
            effective_delivery_adapter, eff_report_url, eff_report_secret = (
                resolve_delivery_adapter(
                    report_delivery_adapter=ctx.get("report_delivery_adapter"),
                    delivery_mode=args.delivery_mode,
                    report_webhook_url=args.report_webhook_url,
                    report_webhook_secret=args.report_webhook_secret,
                    dry_run=bool(args.dry_run),
                    push_reports=True,
                    http_transport=ctx.get("http_transport"),
                )
            )
            scheduler_store = FileSchedulerStore(
                lake_root,
                lock_ttl_seconds=lock_ttl_seconds,
            )
        except (ValueError, AuthConfigurationError, ReportDeliveryError) as exc:
            print_json(
                {
                    "ok": False,
                    "command": "push-report",
                    "stage": "scheduler-config",
                    "error": sanitize_error(str(exc), extra_secrets=all_extra_secrets),
                }
            )
            return 1

        target_resolver = build_cli_target_resolver(
            pack,
            report_webhook_url=args.report_webhook_url,
            report_webhook_secret=args.report_webhook_secret,
            eff_report_url=eff_report_url,
            eff_report_secret=eff_report_secret,
        )

        orchestrator = DailyBatchOrchestrator(
            pack,
            lake_root=lake_root,
            scheduler_store=scheduler_store,
            storage=ctx.get("object_storage"),
            pointer_store=ctx.get("pointer_store"),
            alert_notifier=effective_notifier,
            delivery_adapter=effective_delivery_adapter,
        )
        try:
            push_res = orchestrator.push_reports(
                biz_date=eff_biz_date,
                window_id=window_spec.window_id,
                data_version=args.version,
                dry_run=bool(args.dry_run),
                force=bool(args.force),
                target_keys=args.targets,
                target_resolver=target_resolver,
            )
        except SchedulerLockConflictError as exc:
            print_json(
                {
                    "ok": False,
                    "command": "push-report",
                    "stage": "scheduler-lock",
                    "error": sanitize_error(str(exc), extra_secrets=all_extra_secrets),
                }
            )
            return 1
        except (ValueError, OSError, ReportDeliveryError) as exc:
            print_json(
                {
                    "ok": False,
                    "command": "push-report",
                    "stage": "push-report",
                    "error": sanitize_error(str(exc), extra_secrets=all_extra_secrets),
                }
            )
            return 1

        push_payload: dict[str, Any] = {
            "ok": bool(push_res.ok),
            "command": "push-report",
            "domain_id": push_res.domain_id,
            "biz_date": push_res.biz_date,
            "window_id": push_res.window_id,
            "data_version": push_res.data_version,
            "dry_run": push_res.dry_run,
            "force": bool(args.force),
            "skipped_duplicate": push_res.skipped_duplicate,
            "reports_dispatched": push_res.reports_dispatched,
            "report_targets_sent": list(push_res.report_targets_sent),
            "report_targets_failed": list(push_res.report_targets_failed),
            "deliveries": sanitize_receipt_list(push_res.receipts, all_extra_secrets),
            "alerts": sanitize_alert_list(push_res.alerts, all_extra_secrets),
        }
        if push_res.error:
            push_payload["error"] = sanitize_error(
                push_res.error,
                extra_secrets=all_extra_secrets,
            )
        print_json(push_payload)
        return 0 if push_res.ok else 1


__all__ = ["DailySchedulerPlugin"]
