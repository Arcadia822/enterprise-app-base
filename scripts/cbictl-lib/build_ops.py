"""Local / in-cluster container image build & private registry push for cbictl.

Strictly targets private registry (default registry.example.internal) with ZERO GitHub Artifact uploads.
"""

from __future__ import annotations

import os
import re
import shutil
import subprocess
from pathlib import Path
from typing import Any

from k8s import OperationalError, SafetyGuardError, validate_mutation_flags
from profile import (
    DEFAULT_IMAGE_PREFIX,
    DEFAULT_REGISTRY,
    atomic_write_json,
    reject_symlinks,
    resolve_home,
    utc_now_iso,
    validate_env_name,
    validate_image_prefix,
    validate_image_tag,
    validate_private_registry,
)
from receipts import detect_git_sha, detect_operator
from redact import extract_known_secrets, redact_text

ALL_COMPONENTS = ("api", "web", "pipeline", "status-page")
COMPONENT_DOCKERFILES = {
    "api": "deploy/docker/Dockerfile.api",
    "web": "deploy/docker/Dockerfile.web",
    "pipeline": "deploy/docker/Dockerfile.pipeline",
    "status-page": "deploy/docker/Dockerfile.status-page",
}
DIGEST_RE = re.compile(r"(sha256:[0-9a-f]{64})")
DEFAULT_BUILD_PLATFORM = "linux/amd64"
PLATFORM_RE = re.compile(
    r"^[a-z0-9_.-]+/[a-z0-9_.-]+(?:/[a-z0-9_.-]+)?(?:,[a-z0-9_.-]+/[a-z0-9_.-]+(?:/[a-z0-9_.-]+)?)*$"
)


def validate_build_platform(platform: str) -> str:
    clean = platform.strip()
    if not clean or clean.startswith("-") or not PLATFORM_RE.fullmatch(clean):
        raise SafetyGuardError(
            f"非法的目标架构平台 --platform: {platform!r} (示例: linux/amd64 或 linux/arm64)"
        )
    return clean


def _resolve_builder(requested: str | None) -> str:
    if requested:
        if requested not in ("docker", "nerdctl"):
            raise SafetyGuardError(f"--builder 仅支持 docker 或 nerdctl, 当前值: {requested!r}")
        return os.environ.get(f"CBICTL_{requested.upper()}_BIN", requested)
    for candidate in ("nerdctl", "docker"):
        override = os.environ.get(f"CBICTL_{candidate.upper()}_BIN")
        if override:
            return override
        if shutil.which(candidate):
            return candidate
    return "docker"


def _extract_digest_from_output(text: str) -> str | None:
    matches = DIGEST_RE.findall(text)
    return matches[-1] if matches else None


def _inspect_pushed_digest(builder_bin: str, image_ref: str) -> str | None:
    try:
        proc = subprocess.run(
            [builder_bin, "image", "inspect", "--format", "{{index .RepoDigests 0}}", image_ref],
            capture_output=True,
            text=True,
            timeout=30,
            check=False,
        )
    except OSError:
        return None
    if proc.returncode != 0:
        return None
    return _extract_digest_from_output(proc.stdout)


def run_build(
    *,
    repo_root: Path,
    home: Path,
    component: str,
    env_name: str,
    profile: dict[str, Any] | None,
    registry: str | None,
    tag: str | None,
    builder: str | None,
    platform: str | None = None,
    yes: bool,
    dry_run: bool,
    reason: str | None,
    manifest_out: Path | None = None,
) -> dict[str, Any]:
    env_name = validate_env_name(env_name)
    if component != "all" and component not in ALL_COMPONENTS:
        raise SafetyGuardError(
            f"--component 仅支持 all|{'|'.join(ALL_COMPONENTS)}, 当前值: {component!r}"
        )

    is_dry = validate_mutation_flags(
        yes=yes,
        dry_run=dry_run,
        reason=reason,
        action_label="cbictl build",
    )
    if manifest_out is not None:
        reject_symlinks(manifest_out)

    known_secrets = extract_known_secrets(
        dict(profile.get("env_vars") or {}) if isinstance(profile, dict) else {}
    )
    allowed_regs = [
        r.strip()
        for r in str((profile or {}).get("env_vars", {}).get("CBI_ALLOWED_REGISTRIES", "")).split(",")
        if r.strip()
    ]
    resolved_registry = validate_private_registry(
        registry
        or (profile.get("registry") if profile else None)
        or os.environ.get("CBI_REGISTRY")
        or DEFAULT_REGISTRY,
        extra_allowed=allowed_regs,
    )
    image_prefix = validate_image_prefix(
        (profile.get("image_repo_prefix") if profile else None)
        or os.environ.get("CBI_IMAGE_REPO_PREFIX")
        or DEFAULT_IMAGE_PREFIX
    )

    git_sha = detect_git_sha(repo_root)
    short_sha = git_sha[:12] if git_sha != "unknown" else "dev"
    primary_tag = validate_image_tag((tag or "").strip() or f"{env_name}-{short_sha}")
    sha_tag = f"sha-{short_sha}"

    components = list(ALL_COMPONENTS) if component == "all" else [component]
    builder_bin = _resolve_builder(builder)
    resolved_platform = validate_build_platform(
        (platform or "").strip()
        or os.environ.get("DOCKER_DEFAULT_PLATFORM", "").strip()
        or str((profile or {}).get("env_vars", {}).get("CBI_BUILD_PLATFORM", "")).strip()
        or DEFAULT_BUILD_PLATFORM
    )

    built_items: list[dict[str, Any]] = []
    for comp in components:
        dockerfile_rel = COMPONENT_DOCKERFILES[comp]
        dockerfile_path = repo_root / dockerfile_rel
        image_repo = f"{resolved_registry}/{image_prefix}/{comp}"
        primary_ref = f"{image_repo}:{primary_tag}"
        sha_ref = f"{image_repo}:{sha_tag}"
        build_cmd = [
            builder_bin,
            "build",
            "--platform",
            resolved_platform,
            "-f",
            str(dockerfile_path),
            "--build-arg",
            f"GIT_SHA={git_sha}",
            "-t",
            primary_ref,
            "-t",
            sha_ref,
            str(repo_root),
        ]
        push_cmds = [[builder_bin, "push", primary_ref]]
        if sha_ref != primary_ref:
            push_cmds.append([builder_bin, "push", sha_ref])

        if is_dry:
            built_items.append(
                {
                    "component": comp,
                    "dockerfile": dockerfile_rel,
                    "dockerfile_exists": dockerfile_path.is_file(),
                    "image": primary_ref,
                    "sha_image": sha_ref,
                    "tag": primary_tag,
                    "digest": None,
                    "pushed": False,
                    "planned_commands": [" ".join(build_cmd), *(" ".join(c) for c in push_cmds)],
                }
            )
            continue

        if not dockerfile_path.is_file():
            raise OperationalError(f"缺少 Dockerfile: {dockerfile_path}")

        try:
            bproc = subprocess.run(
                build_cmd,
                cwd=str(repo_root),
                capture_output=True,
                text=True,
                timeout=1800,
                check=False,
            )
        except FileNotFoundError as exc:
            raise OperationalError(f"未找到容器构建工具: {builder_bin}") from exc
        if bproc.returncode != 0:
            raise OperationalError(
                f"构建 {comp} 镜像失败 (exit {bproc.returncode}): "
                f"{redact_text(bproc.stderr.strip() or bproc.stdout.strip(), known_secrets)}"
            )

        digest: str | None = None
        for pcmd in push_cmds:
            pproc = subprocess.run(
                pcmd,
                cwd=str(repo_root),
                capture_output=True,
                text=True,
                timeout=600,
                check=False,
            )
            if pproc.returncode != 0:
                raise OperationalError(
                    f"推送 {comp} 镜像至私有仓库 {resolved_registry} 失败 (exit {pproc.returncode}): "
                    f"{redact_text(pproc.stderr.strip() or pproc.stdout.strip(), known_secrets)}"
                )
            if digest is None:
                digest = _extract_digest_from_output(pproc.stdout + "\n" + pproc.stderr)

        if digest is None:
            digest = _inspect_pushed_digest(builder_bin, primary_ref)
        if digest is None:
            raise OperationalError(
                f"推送 {primary_ref} 完成但未能捕获不可变镜像摘要 (sha256:...)"
            )

        built_items.append(
            {
                "component": comp,
                "dockerfile": dockerfile_rel,
                "image": primary_ref,
                "sha_image": sha_ref,
                "immutable_ref": f"{image_repo}@{digest}",
                "tag": primary_tag,
                "digest": digest,
                "pushed": True,
            }
        )

    result: dict[str, Any] = {
        "schema_version": "app-base.build-manifest.v1",
        "timestamp": utc_now_iso(),
        "operator": detect_operator(),
        "env": env_name,
        "registry": resolved_registry,
        "builder": Path(builder_bin).name,
        "platform": resolved_platform,
        "git_sha": git_sha,
        "tag": primary_tag,
        "dry_run": is_dry,
        "reason": redact_text((reason or "").strip() or ("dry-run preview" if is_dry else ""), known_secrets),
        "github_artifact_upload": False,
        "components": built_items,
    }

    if not is_dry:
        builds_dir = resolve_home(home) / "builds"
        stamp = result["timestamp"].replace(":", "").replace("-", "")
        build_path = builds_dir / f"build-{stamp}-{short_sha}.json"
        atomic_write_json(build_path, result, mode=0o600, chmod_parent=True)
        result["build_manifest_path"] = str(build_path)
        latest_path = builds_dir / f"latest-{env_name}.json"
        atomic_write_json(latest_path, result, mode=0o600, chmod_parent=True)
        if manifest_out is not None:
            out_path = reject_symlinks(manifest_out)
            atomic_write_json(out_path, result, mode=0o600, chmod_parent=False)

    return result
