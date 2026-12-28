"""Local / in-cluster container image build & private registry push for cbictl.

Strictly targets private registry (default registry.example.internal) with ZERO GitHub Artifact uploads.
"""

from __future__ import annotations

import concurrent.futures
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
DEFAULT_BUILD_PARALLELISM = 4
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


def resolve_build_parallelism(
    jobs: int | None,
    *,
    profile: dict[str, Any] | None,
    component_count: int,
) -> int:
    """Resolve safe build concurrency from --jobs > CBI_BUILD_PARALLELISM > profile > host default."""
    if jobs is not None:
        if isinstance(jobs, bool) or not isinstance(jobs, int) or jobs < 1:
            raise SafetyGuardError(f"非法的并行度 --jobs: {jobs!r} (必须为 >= 1 的整数)")
        requested = jobs
    else:
        raw_env = (
            os.environ.get("CBI_BUILD_PARALLELISM", "").strip()
            or str((profile or {}).get("env_vars", {}).get("CBI_BUILD_PARALLELISM", "")).strip()
        )
        if raw_env:
            if not re.fullmatch(r"[0-9]+", raw_env) or int(raw_env) < 1:
                raise SafetyGuardError(
                    f"非法的并行度 CBI_BUILD_PARALLELISM: {raw_env!r} (必须为 >= 1 的整数)"
                )
            requested = int(raw_env)
        elif component_count > 1:
            cpu_count = max(1, os.cpu_count() or 1)
            requested = min(DEFAULT_BUILD_PARALLELISM, cpu_count)
        else:
            requested = 1
    return max(1, min(requested, max(1, component_count)))


def _build_subprocess_env() -> dict[str, str]:
    """Return subprocess environment with BuildKit explicitly enabled for container builds."""
    env = dict(os.environ)
    env["DOCKER_BUILDKIT"] = "1"
    return env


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


def _inspect_pushed_digest(
    builder_bin: str,
    image_ref: str,
    *,
    env: dict[str, str] | None = None,
) -> str | None:
    try:
        proc = subprocess.run(
            [builder_bin, "image", "inspect", "--format", "{{index .RepoDigests 0}}", image_ref],
            capture_output=True,
            text=True,
            env=env,
            timeout=30,
            check=False,
        )
    except OSError:
        return None
    if proc.returncode != 0:
        return None
    return _extract_digest_from_output(proc.stdout)


def _build_and_push_component(
    *,
    comp: str,
    dockerfile_rel: str,
    repo_root: Path,
    builder_bin: str,
    build_cmd: list[str],
    push_cmds: list[list[str]],
    resolved_registry: str,
    image_repo: str,
    primary_tag: str,
    primary_ref: str,
    sha_ref: str,
    known_secrets: list[str],
    subprocess_env: dict[str, str],
) -> dict[str, Any]:
    try:
        bproc = subprocess.run(
            build_cmd,
            cwd=str(repo_root),
            capture_output=True,
            text=True,
            env=subprocess_env,
            timeout=1800,
            check=False,
        )
    except FileNotFoundError as exc:
        raise OperationalError(f"未找到容器构建工具: {builder_bin}") from exc
    except subprocess.TimeoutExpired as exc:
        raw_out = (exc.stderr or exc.stdout or "")
        if isinstance(raw_out, bytes):
            raw_out = raw_out.decode("utf-8", errors="replace")
        raise OperationalError(
            f"构建 {comp} 镜像超时 ({exc.timeout}s): {redact_text(str(raw_out).strip(), known_secrets)}"
        ) from exc
    except OSError as exc:
        raise OperationalError(
            f"启动容器构建工具失败 ({builder_bin}): {redact_text(str(exc), known_secrets)}"
        ) from exc
    if bproc.returncode != 0:
        raise OperationalError(
            f"构建 {comp} 镜像失败 (exit {bproc.returncode}): "
            f"{redact_text(bproc.stderr.strip() or bproc.stdout.strip(), known_secrets)}"
        )

    digest: str | None = None
    for pcmd in push_cmds:
        try:
            pproc = subprocess.run(
                pcmd,
                cwd=str(repo_root),
                capture_output=True,
                text=True,
                env=subprocess_env,
                timeout=600,
                check=False,
            )
        except FileNotFoundError as exc:
            raise OperationalError(f"未找到容器构建工具: {builder_bin}") from exc
        except subprocess.TimeoutExpired as exc:
            raw_out = (exc.stderr or exc.stdout or "")
            if isinstance(raw_out, bytes):
                raw_out = raw_out.decode("utf-8", errors="replace")
            raise OperationalError(
                f"推送 {comp} 镜像至私有仓库 {resolved_registry} 超时 ({exc.timeout}s): "
                f"{redact_text(str(raw_out).strip(), known_secrets)}"
            ) from exc
        except OSError as exc:
            raise OperationalError(
                f"推送 {comp} 镜像至私有仓库 {resolved_registry} 启动失败: "
                f"{redact_text(str(exc), known_secrets)}"
            ) from exc
        if pproc.returncode != 0:
            raise OperationalError(
                f"推送 {comp} 镜像至私有仓库 {resolved_registry} 失败 (exit {pproc.returncode}): "
                f"{redact_text(pproc.stderr.strip() or pproc.stdout.strip(), known_secrets)}"
            )
        if digest is None:
            digest = _extract_digest_from_output(pproc.stdout + "\n" + pproc.stderr)

    if digest is None:
        digest = _inspect_pushed_digest(builder_bin, primary_ref, env=subprocess_env)
    if digest is None:
        raise OperationalError(
            f"推送 {primary_ref} 完成但未能捕获不可变镜像摘要 (sha256:...)"
        )

    return {
        "component": comp,
        "dockerfile": dockerfile_rel,
        "image": primary_ref,
        "sha_image": sha_ref,
        "immutable_ref": f"{image_repo}@{digest}",
        "tag": primary_tag,
        "digest": digest,
        "pushed": True,
    }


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
    jobs: int | None = None,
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
    parallelism = resolve_build_parallelism(
        jobs,
        profile=profile,
        component_count=len(components),
    )

    component_specs: list[dict[str, Any]] = []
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
        planned_commands = [" ".join(build_cmd), *(" ".join(c) for c in push_cmds)]
        component_specs.append(
            {
                "comp": comp,
                "dockerfile_rel": dockerfile_rel,
                "dockerfile_path": dockerfile_path,
                "image_repo": image_repo,
                "primary_ref": primary_ref,
                "sha_ref": sha_ref,
                "build_cmd": build_cmd,
                "push_cmds": push_cmds,
                "planned_commands": planned_commands,
            }
        )

    built_items: list[dict[str, Any]] = []
    if is_dry:
        for spec in component_specs:
            built_items.append(
                {
                    "component": spec["comp"],
                    "dockerfile": spec["dockerfile_rel"],
                    "dockerfile_exists": spec["dockerfile_path"].is_file(),
                    "image": spec["primary_ref"],
                    "sha_image": spec["sha_ref"],
                    "tag": primary_tag,
                    "digest": None,
                    "pushed": False,
                    "planned_commands": spec["planned_commands"],
                }
            )
    else:
        missing_dockerfiles = [
            str(spec["dockerfile_path"])
            for spec in component_specs
            if not spec["dockerfile_path"].is_file()
        ]
        if missing_dockerfiles:
            raise OperationalError(f"缺少 Dockerfile: {', '.join(missing_dockerfiles)}")

        subprocess_env = _build_subprocess_env()
        results_by_comp: dict[str, dict[str, Any]] = {}
        errors_by_comp: dict[str, str] = {}

        if parallelism == 1 or len(component_specs) == 1:
            for spec in component_specs:
                try:
                    results_by_comp[spec["comp"]] = _build_and_push_component(
                        comp=spec["comp"],
                        dockerfile_rel=spec["dockerfile_rel"],
                        repo_root=repo_root,
                        builder_bin=builder_bin,
                        build_cmd=spec["build_cmd"],
                        push_cmds=spec["push_cmds"],
                        resolved_registry=resolved_registry,
                        image_repo=spec["image_repo"],
                        primary_tag=primary_tag,
                        primary_ref=spec["primary_ref"],
                        sha_ref=spec["sha_ref"],
                        known_secrets=known_secrets,
                        subprocess_env=subprocess_env,
                    )
                except Exception as exc:  # noqa: BLE001
                    errors_by_comp[spec["comp"]] = redact_text(str(exc), known_secrets)
        else:
            with concurrent.futures.ThreadPoolExecutor(max_workers=parallelism) as executor:
                future_by_comp = {
                    spec["comp"]: executor.submit(
                        _build_and_push_component,
                        comp=spec["comp"],
                        dockerfile_rel=spec["dockerfile_rel"],
                        repo_root=repo_root,
                        builder_bin=builder_bin,
                        build_cmd=spec["build_cmd"],
                        push_cmds=spec["push_cmds"],
                        resolved_registry=resolved_registry,
                        image_repo=spec["image_repo"],
                        primary_tag=primary_tag,
                        primary_ref=spec["primary_ref"],
                        sha_ref=spec["sha_ref"],
                        known_secrets=known_secrets,
                        subprocess_env=subprocess_env,
                    )
                    for spec in component_specs
                }
                for comp in components:
                    fut = future_by_comp[comp]
                    try:
                        results_by_comp[comp] = fut.result()
                    except Exception as exc:  # noqa: BLE001
                        errors_by_comp[comp] = redact_text(str(exc), known_secrets)

        if errors_by_comp:
            if len(components) == 1:
                raise OperationalError(errors_by_comp[components[0]])
            ordered_errors = [
                f"[{comp}] {errors_by_comp[comp]}"
                for comp in components
                if comp in errors_by_comp
            ]
            mode_label = "并行构建失败" if parallelism > 1 else "构建失败"
            raise OperationalError(
                f"{mode_label} ({len(ordered_errors)}/{len(components)} 组件失败): "
                + "; ".join(ordered_errors)
            )

        built_items = [results_by_comp[comp] for comp in components]

    result: dict[str, Any] = {
        "schema_version": "app-base.build-manifest.v1",
        "timestamp": utc_now_iso(),
        "operator": detect_operator(),
        "env": env_name,
        "registry": resolved_registry,
        "builder": Path(builder_bin).name,
        "platform": resolved_platform,
        "parallelism": parallelism,
        "buildkit": True,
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
