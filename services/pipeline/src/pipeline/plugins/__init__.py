"""Optional operational workflow plugins for `pipeline.cli`.

Separates domain-agnostic base pipeline commands (`status`, `run`, `run-local`,
`validate-source`, `publish`, `swap-pointer`, `rollback`, `rollback-drill`) from
optional operational plugins (`org-reconcile`, `warmup-slices`, `schedule-plan`,
`daily-run`, `push-report`).
"""

from __future__ import annotations

import argparse
import os
from typing import Any, Mapping, Protocol, Sequence, runtime_checkable

from .daily_scheduler import DailySchedulerPlugin
from .org_reconcile import OrgReconcilePlugin
from .warmup import WarmupPlugin


@runtime_checkable
class PipelineCliPlugin(Protocol):
    plugin_id: str
    commands: tuple[str, ...]

    def register_subparsers(
        self,
        subparsers: Any,
        helpers: Mapping[str, Any],
    ) -> None: ...

    def handle(
        self,
        command: str,
        args: argparse.Namespace,
        ctx: Mapping[str, Any],
    ) -> int | None: ...


class PipelinePluginRegistry:
    """Registry managing optional CLI plugins mounted on top of the minimal base CLI."""

    def __init__(self) -> None:
        self._plugins: dict[str, PipelineCliPlugin] = {}
        self._command_owner: dict[str, PipelineCliPlugin] = {}

    def register(self, plugin: PipelineCliPlugin) -> None:
        pid = plugin.plugin_id.strip()
        if not pid:
            raise ValueError("Plugin plugin_id must be non-empty")
        if pid in self._plugins:
            raise ValueError(f"Duplicate pipeline CLI plugin: {pid!r}")
        for cmd in plugin.commands:
            if cmd in self._command_owner:
                raise ValueError(
                    f"Command {cmd!r} already registered by plugin {self._command_owner[cmd].plugin_id!r}"
                )
        self._plugins[pid] = plugin
        for cmd in plugin.commands:
            self._command_owner[cmd] = plugin

    @property
    def plugin_ids(self) -> tuple[str, ...]:
        return tuple(self._plugins.keys())

    @property
    def commands(self) -> tuple[str, ...]:
        return tuple(self._command_owner.keys())

    def has_command(self, command: str) -> bool:
        return command in self._command_owner

    def register_all_subparsers(
        self,
        subparsers: Any,
        helpers: Mapping[str, Any],
    ) -> None:
        for plugin in self._plugins.values():
            plugin.register_subparsers(subparsers, helpers)

    def dispatch(
        self,
        command: str,
        args: argparse.Namespace,
        ctx: Mapping[str, Any],
    ) -> int | None:
        plugin = self._command_owner.get(command)
        if plugin is None:
            return None
        return plugin.handle(command, args, ctx)


def create_default_plugin_registry(
    *,
    include_bi_ops: bool | None = None,
    enabled_plugins: Sequence[str] | None = None,
    env: Mapping[str, str] | None = None,
) -> PipelinePluginRegistry:
    """Build plugin registry, honoring `ETL_PIPELINE_PLUGINS` (e.g. `none`/`minimal` or comma list)."""
    registry = PipelinePluginRegistry()
    if include_bi_ops is False:
        return registry

    all_plugins: tuple[PipelineCliPlugin, ...] = (
        OrgReconcilePlugin(),
        DailySchedulerPlugin(),
        WarmupPlugin(),
    )

    if enabled_plugins is not None:
        wanted = {p.strip().lower() for p in enabled_plugins if p.strip()}
        for plugin in all_plugins:
            if plugin.plugin_id.lower() in wanted:
                registry.register(plugin)
        return registry

    src_env = os.environ if env is None else env
    raw_env = (src_env.get("ETL_PIPELINE_PLUGINS") or "").strip().lower()
    if raw_env in ("none", "minimal", "base"):
        return registry
    if raw_env and raw_env != "all":
        wanted = {tok.strip() for tok in raw_env.split(",") if tok.strip()}
        for plugin in all_plugins:
            if plugin.plugin_id.lower() in wanted:
                registry.register(plugin)
        return registry

    for plugin in all_plugins:
        registry.register(plugin)
    return registry


__all__ = [
    "DailySchedulerPlugin",
    "OrgReconcilePlugin",
    "PipelineCliPlugin",
    "PipelinePluginRegistry",
    "WarmupPlugin",
    "create_default_plugin_registry",
]
