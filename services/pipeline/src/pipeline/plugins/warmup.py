"""Optional CLI plugin for `warmup-slices` (3-tier edge slice pre-warming)."""

from __future__ import annotations

import argparse
from pathlib import Path
from typing import Any, Mapping

from local_bi_etl_core import (
    DEFAULT_EDGE_SIGNATURE_TTL_SECONDS,
    LakeWriter,
    ObjectStorageAdapter,
    ThreeTierWarmupOrchestrator,
    validate_lake_identifier,
)


class WarmupPlugin:
    plugin_id = "warmup-slices"
    commands = ("warmup-slices",)

    def register_subparsers(
        self,
        subparsers: Any,
        helpers: Mapping[str, Any],
    ) -> None:
        valid_storage_drivers = helpers["valid_storage_drivers"]
        p_warmup = subparsers.add_parser(
            "warmup-slices",
            help="按三层优先级与严格层间屏障预热已发布版本的可边缘缓存切片",
        )
        p_warmup.add_argument("--domain", dest="sub_domain", default=None, help="目标业务域 ID")
        p_warmup.add_argument("--lake-root", dest="sub_lake_root", default=None, help="湖仓根目录")
        p_warmup.add_argument(
            "--version",
            default=None,
            help="目标数据版本号（默认取当前活跃发布指针）",
        )
        p_warmup.add_argument(
            "--base-url",
            default=None,
            help="边缘基准 URL（默认取 DCDN_WARMUP_BASE_URL）",
        )
        p_warmup.add_argument(
            "--edge-regions",
            default=None,
            help="边缘区域逗号分隔列表（默认取 DCDN_WARMUP_REGIONS 或 default）",
        )
        p_warmup.add_argument(
            "--max-concurrency",
            type=int,
            default=4,
            help="单层最大并发请求数（默认 4）",
        )
        p_warmup.add_argument(
            "--max-retries",
            type=int,
            default=2,
            help="429/5xx/传输异常最大重试次数（默认 2）",
        )
        p_warmup.add_argument(
            "--path-style",
            default="version_prefix",
            choices=("version_prefix", "domain_first"),
            help="签名切片路径风格（version_prefix 或 domain_first）",
        )
        p_warmup.add_argument(
            "--http-method",
            default="GET",
            choices=("GET", "HEAD"),
            help="预热 HTTP 方法（GET 或 HEAD）",
        )
        p_warmup.add_argument(
            "--security-epoch",
            type=int,
            default=None,
            help="边缘签名安全纪元（默认取 AUTH_SECURITY_EPOCH 或 1）",
        )
        p_warmup.add_argument(
            "--signature-ttl",
            type=int,
            default=DEFAULT_EDGE_SIGNATURE_TTL_SECONDS,
            help="边缘签名有效期秒数（1..900，默认 300）",
        )
        p_warmup.add_argument(
            "--include-non-edge",
            action="store_true",
            help="同时预热 edge_cacheable=false 的切片（默认仅预热可边缘缓存切片）",
        )
        p_warmup.add_argument(
            "--allow-insecure-http",
            action="store_true",
            help="允许非回环地址使用 http://（默认仅允许 https:// 与本地回环）",
        )
        p_warmup.add_argument(
            "--storage-driver",
            default=None,
            choices=valid_storage_drivers,
            help="对象存储后端（local/memory/s3/oss/tos，默认取 OBJECT_STORAGE_DRIVER）",
        )
        p_warmup.add_argument(
            "--dry-run",
            action="store_true",
            help="仅生成三层预热计划，零网络请求、零台账写入",
        )
        p_warmup.add_argument(
            "--force",
            action="store_true",
            help="忽略已完成预热台账，强制重新执行预热",
        )

    def handle(
        self,
        command: str,
        args: argparse.Namespace,
        ctx: Mapping[str, Any],
    ) -> int | None:
        if command != "warmup-slices":
            return None

        domain_id: str = ctx["domain_id"]
        lake_root: Path = ctx["lake_root"]
        print_json = ctx["print_json"]
        sanitize_error = ctx["sanitize_error_message"]
        resolve_env_nonempty = ctx["resolve_env_nonempty"]
        resolve_domain_pack = ctx["resolve_domain_pack"]
        resolve_storage_and_pointer_store = ctx["resolve_storage_and_pointer_store"]
        extract_storage_secrets = ctx["extract_storage_secrets"]
        build_warmup_config_for_cli = ctx["build_warmup_config_for_cli"]
        load_release_manifest_for_warmup = ctx["load_release_manifest_for_warmup"]
        lake_publish_errors = ctx["lake_publish_errors"]

        all_extra_secrets: tuple[str | None, ...] = (
            resolve_env_nonempty("AUTH_EDGE_SIGNING_SECRET"),
            resolve_env_nonempty("AUTH_SESSION_SECRET"),
        )
        storage: ObjectStorageAdapter | None = None
        try:
            clean_domain = validate_lake_identifier(domain_id, "domain_id")
            pack = resolve_domain_pack(clean_domain)
            storage, cp_store = resolve_storage_and_pointer_store(
                lake_root=lake_root,
                storage_driver=getattr(args, "storage_driver", None),
                object_storage=ctx.get("object_storage"),
                pointer_store=ctx.get("pointer_store"),
                http_transport=ctx.get("http_transport"),
            )
            all_extra_secrets = (*all_extra_secrets, *extract_storage_secrets(storage))
            if args.version is not None:
                target_version = validate_lake_identifier(str(args.version).strip(), "version")
            else:
                cp_ptr = cp_store.get_release_pointer(clean_domain)
                if cp_ptr is not None:
                    target_version = cp_ptr.active_version
                else:
                    disk_status = LakeWriter(lake_root).inspect_status(clean_domain)
                    if not disk_status.active_version:
                        print_json(
                            {
                                "ok": False,
                                "command": "warmup-slices",
                                "domain_id": clean_domain,
                                "stage": "version-resolve",
                                "error": f"No active release pointer found for domain {clean_domain!r}; pass --version explicitly",
                            }
                        )
                        return 1
                    target_version = disk_status.active_version

            warmup_cfg, warmup_secrets = build_warmup_config_for_cli(
                base_url=args.base_url,
                edge_regions=args.edge_regions,
                max_concurrency=args.max_concurrency,
                max_retries=args.max_retries,
                path_style=args.path_style,
                http_method=args.http_method,
                security_epoch=args.security_epoch,
                signature_ttl=args.signature_ttl,
                edge_only=not bool(args.include_non_edge),
                allow_insecure_http=bool(args.allow_insecure_http),
                dry_run=bool(args.dry_run),
                explicit_signing_key=ctx.get("warmup_signing_key"),
            )
            all_extra_secrets = (*all_extra_secrets, *warmup_secrets)
        except lake_publish_errors as exc:
            print_json(
                {
                    "ok": False,
                    "command": "warmup-slices",
                    "stage": "warmup-config",
                    "error": sanitize_error(str(exc), extra_secrets=all_extra_secrets),
                }
            )
            return 1

        release_manifest = load_release_manifest_for_warmup(
            storage,
            lake_root,
            clean_domain,
            target_version,
        )
        warmup_orchestrator = ThreeTierWarmupOrchestrator(
            pack,
            warmup_cfg,
            transport=ctx.get("warmup_transport"),
            lake_root=lake_root,
        )
        try:
            receipt = warmup_orchestrator.run_warmup(
                data_version=target_version,
                dry_run=bool(args.dry_run),
                force=bool(args.force),
                release_manifest=release_manifest,
            )
        except Exception as exc:
            print_json(
                {
                    "ok": False,
                    "command": "warmup-slices",
                    "domain_id": clean_domain,
                    "data_version": target_version,
                    "stage": "warmup-exec",
                    "error": sanitize_error(str(exc), extra_secrets=all_extra_secrets),
                }
            )
            return 1

        warmup_payload: dict[str, Any] = {
            "command": "warmup-slices",
            **receipt.to_dict(),
        }
        if warmup_payload.get("error"):
            warmup_payload["error"] = sanitize_error(
                str(warmup_payload["error"]),
                extra_secrets=all_extra_secrets,
            )
        print_json(warmup_payload)
        return 0 if receipt.ok else 1


__all__ = ["WarmupPlugin"]
