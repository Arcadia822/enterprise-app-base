"""Semantic Commit -> SemVer / CHANGELOG / release-manifest.json and Registry v2 (Internal + Harbor) publish/verify.

Pure Python standard library (urllib + ssl + hashlib + tarfile) — ZERO docker/skopeo/GitHub Artifact dependencies.
"""

from __future__ import annotations

import base64
import hashlib
import json
import os
import re
import ssl
import subprocess
import tarfile
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any, Iterable

from k8s import OperationalError, SafetyGuardError, validate_mutation_flags
from profile import (
    DEFAULT_IMAGE_PREFIX,
    DEFAULT_REGISTRY,
    atomic_write_json,
    reject_symlinks,
    resolve_home,
    utc_now_iso,
    validate_image_prefix,
    validate_image_tag,
    validate_private_registry,
)
from receipts import detect_git_sha, detect_operator
from redact import redact_text

HARBOR_DEFAULT_REGISTRY = "registry.example.internal/app-base"
HARBOR_DEFAULT_PROJECT_ID = 1

RELEASE_MANIFEST_SCHEMA = "app-base.release-manifest.v1"
PUBLISH_RECEIPT_SCHEMA = "app-base.publish-receipt.v1"

OCI_MANIFEST_MEDIA_TYPE = "application/vnd.oci.image.manifest.v1+json"
DOCKER_V2_MANIFEST_MEDIA_TYPE = "application/vnd.docker.distribution.manifest.v2+json"
ACCEPT_MANIFEST_TYPES = ", ".join(
    [
        OCI_MANIFEST_MEDIA_TYPE,
        DOCKER_V2_MANIFEST_MEDIA_TYPE,
        "application/vnd.oci.image.index.v1+json",
        "application/vnd.docker.distribution.manifest.list.v2+json",
    ]
)

SEMVER_RE = re.compile(r"^v?(\d+)\.(\d+)\.(\d+)$")
CONVENTIONAL_RE = re.compile(r"^([a-z]+)(?:\(([^)]+)\))?(!)?:\s*(.+)$")
DIGEST_RE = re.compile(r"^sha256:[0-9a-f]{64}$")
WWW_AUTH_PARAM_RE = re.compile(r'([a-zA-Z0-9_]+)="([^"]*)"')
MAX_METADATA_BYTES = 4 * 1024 * 1024


def parse_semver(version: str) -> tuple[int, int, int]:
    m = SEMVER_RE.fullmatch(version.strip())
    if not m:
        raise SafetyGuardError(f"非法三段式语义版本号: {version!r} (示例: 1.2.3)")
    return int(m.group(1)), int(m.group(2)), int(m.group(3))


def parse_conventional_commit(sha: str, subject: str, body: str = "") -> dict[str, Any]:
    subj = subject.strip()
    m = CONVENTIONAL_RE.match(subj)
    breaking = "BREAKING CHANGE:" in body or "BREAKING-CHANGE:" in body
    if m:
        ctype = m.group(1).lower()
        scope = m.group(2)
        if m.group(3) == "!":
            breaking = True
        desc = m.group(4).strip()
    else:
        ctype = "other"
        scope = None
        desc = subj

    if breaking:
        bump = "major"
    elif ctype == "feat":
        bump = "minor"
    elif ctype in ("fix", "perf", "refactor"):
        bump = "patch"
    else:
        bump = "none"

    return {
        "sha": sha[:12],
        "type": ctype,
        "scope": scope,
        "breaking": breaking,
        "description": desc,
        "subject": subj,
        "bump": bump,
    }


def derive_next_semver(base_version: str, parsed_commits: list[dict[str, Any]]) -> tuple[str, str]:
    """Derive (next_version, bump_kind) from Conventional Commits."""
    major, minor, patch = parse_semver(base_version)
    bumps = {c.get("bump", "none") for c in parsed_commits}
    if "major" in bumps:
        return f"{major + 1}.0.0", "major"
    if "minor" in bumps:
        return f"{major}.{minor + 1}.0", "minor"
    if "patch" in bumps:
        return f"{major}.{minor}.{patch + 1}", "patch"
    return f"{major}.{minor}.{patch}", "none"


def collect_git_commits(
    repo_root: Path,
    *,
    from_ref: str | None = None,
    to_ref: str = "HEAD",
) -> tuple[str, list[dict[str, Any]]]:
    """Collect commits from git log and detect base version tag when from_ref is omitted."""
    base_tag = from_ref
    base_version = "0.0.0"
    if not base_tag:
        tag_proc = subprocess.run(
            ["git", "-C", str(repo_root), "describe", "--tags", "--abbrev=0", "--match", "v[0-9]*"],
            capture_output=True,
            text=True,
            timeout=10,
            check=False,
        )
        if tag_proc.returncode == 0 and tag_proc.stdout.strip():
            base_tag = tag_proc.stdout.strip()
            try:
                maj, mn, pt = parse_semver(base_tag)
                base_version = f"{maj}.{mn}.{pt}"
            except SafetyGuardError:
                base_tag = None

    rev_range = f"{base_tag}..{to_ref}" if base_tag else to_ref
    log_proc = subprocess.run(
        ["git", "-C", str(repo_root), "log", rev_range, "--format=%H%x1f%s%x1f%b%x1e"],
        capture_output=True,
        text=True,
        timeout=15,
        check=False,
    )
    if log_proc.returncode != 0:
        raise OperationalError(f"读取 git 提交历史失败: {log_proc.stderr.strip()}")

    commits: list[dict[str, Any]] = []
    for raw_rec in log_proc.stdout.split("\x1e"):
        rec = raw_rec.strip()
        if not rec:
            continue
        parts = rec.split("\x1f")
        sha = parts[0].strip()
        subject = parts[1].strip() if len(parts) > 1 else ""
        body = parts[2].strip() if len(parts) > 2 else ""
        commits.append(parse_conventional_commit(sha, subject, body))
    return base_version, commits


def render_changelog_section(version: str, release_date: str, commits: list[dict[str, Any]]) -> str:
    """Render a structured Conventional Changelog section."""
    breaking = [c for c in commits if c.get("breaking")]
    feats = [c for c in commits if not c.get("breaking") and c.get("type") == "feat"]
    fixes = [c for c in commits if not c.get("breaking") and c.get("type") in ("fix", "perf")]
    refactors = [c for c in commits if not c.get("breaking") and c.get("type") == "refactor"]
    others = [
        c
        for c in commits
        if not c.get("breaking") and c.get("type") not in ("feat", "fix", "perf", "refactor")
    ]

    lines = [f"## v{version} ({release_date})", ""]

    def _add_group(title: str, items: list[dict[str, Any]]) -> None:
        if not items:
            return
        lines.append(f"### {title}")
        for item in items:
            scope = f"**{item['scope']}**: " if item.get("scope") else ""
            lines.append(f"- {scope}{item['description']} (`{item['sha']}`)")
        lines.append("")

    _add_group("Breaking Changes", breaking)
    _add_group("Features", feats)
    _add_group("Fixes & Performance", fixes)
    _add_group("Refactoring", refactors)
    _add_group("Maintenance", others)

    if len(lines) == 2:
        lines.append("- No user-facing commits recorded.")
        lines.append("")
    return "\n".join(lines)


def _merge_changelog(existing: str, section: str, version: str) -> str:
    header = "# Changelog\n\n"
    if not existing.strip():
        return header + section
    if f"## v{version} (" in existing:
        # Replace existing section for idempotency if re-generated for same version.
        pattern = re.compile(rf"## v{re.escape(version)} \(.*?(?=\n## v|\Z)", re.DOTALL)
        return pattern.sub(section.rstrip(), existing).rstrip() + "\n"
    if existing.startswith("# "):
        first_nl = existing.find("\n")
        title = existing[: first_nl + 1]
        rest = existing[first_nl + 1 :].lstrip("\n")
        return f"{title}\n{section}\n{rest}".rstrip() + "\n"
    return f"{header}{section}\n{existing}".rstrip() + "\n"


def _latest_repo_migration_version(repo_root: Path) -> str | None:
    mig_dir = repo_root / "db" / "migrations"
    if not mig_dir.is_dir():
        return None
    files = sorted(p.stem for p in mig_dir.glob("*.sql") if p.is_file())
    return files[-1] if files else None


def run_release(
    *,
    repo_root: Path,
    home: Path,
    env_name: str | None,
    explicit_version: str | None,
    base_version_override: str | None,
    from_ref: str | None,
    to_ref: str,
    commits_file: Path | None,
    build_manifest: Path | None,
    changelog_out: Path | None,
    manifest_out: Path | None,
    tag_git: bool,
    yes: bool,
    dry_run: bool,
    reason: str | None,
) -> dict[str, Any]:
    """Derive SemVer from Conventional Commits, generate CHANGELOG.md and release-manifest.json."""
    is_dry = validate_mutation_flags(
        yes=yes,
        dry_run=dry_run,
        reason=reason,
        action_label="cbictl release",
    )
    if changelog_out is not None:
        reject_symlinks(changelog_out)
    if manifest_out is not None:
        reject_symlinks(manifest_out)
    if commits_file is not None:
        reject_symlinks(commits_file)
    if build_manifest is not None:
        reject_symlinks(build_manifest)

    if commits_file is not None:
        raw_commits = json.loads(commits_file.read_text(encoding="utf-8"))
        if not isinstance(raw_commits, list):
            raise SafetyGuardError("--commits-file 必须为 JSON 提交列表")
        commits = [
            parse_conventional_commit(
                str(c.get("sha", "0000000")),
                str(c.get("subject", "")),
                str(c.get("body", "")),
            )
            for c in raw_commits
            if isinstance(c, dict)
        ]
        detected_base = "0.0.0"
    else:
        detected_base, commits = collect_git_commits(repo_root, from_ref=from_ref, to_ref=to_ref)

    base_ver = base_version_override or detected_base
    parse_semver(base_ver)

    if explicit_version:
        maj, mn, pt = parse_semver(explicit_version)
        next_version = f"{maj}.{mn}.{pt}"
        bump = "explicit"
    else:
        next_version, bump = derive_next_semver(base_ver, commits)

    now_iso = utc_now_iso()
    release_date = now_iso[:10]
    git_sha = detect_git_sha(repo_root)
    changelog_section = render_changelog_section(next_version, release_date, commits)

    components: list[dict[str, Any]] = []
    if build_manifest is not None and build_manifest.is_file():
        bm = json.loads(build_manifest.read_text(encoding="utf-8"))
        if isinstance(bm.get("components"), list):
            components = list(bm["components"])
    elif env_name:
        latest_bm = resolve_home(home) / "builds" / f"latest-{env_name}.json"
        if latest_bm.is_file() and not latest_bm.is_symlink():
            bm = json.loads(latest_bm.read_text(encoding="utf-8"))
            if isinstance(bm.get("components"), list):
                components = list(bm["components"])

    manifest: dict[str, Any] = {
        "schema_version": RELEASE_MANIFEST_SCHEMA,
        "version": next_version,
        "tag": f"v{next_version}",
        "previous_version": base_ver,
        "bump": bump,
        "git_sha": git_sha,
        "created_at": now_iso,
        "operator": detect_operator(),
        "env": env_name,
        "dry_run": is_dry,
        "reason": redact_text((reason or "").strip() or ("dry-run preview" if is_dry else "")),
        "db_schema_version": _latest_repo_migration_version(repo_root),
        "registries": {
            "internal": f"{DEFAULT_REGISTRY}/{DEFAULT_IMAGE_PREFIX}",
            "harbor": {
                "registry": HARBOR_DEFAULT_REGISTRY,
                "project_id": HARBOR_DEFAULT_PROJECT_ID,
            },
        },
        "github_artifact_upload": False,
        "github_repo_variables_used": False,
        "commit_count": len(commits),
        "commits": commits,
        "components": components,
        "changelog_section": changelog_section,
    }

    if is_dry:
        manifest["planned_actions"] = [
            f"write release-manifest.json for v{next_version}",
            f"update CHANGELOG.md with {len(commits)} commits (bump={bump})",
            *(["git tag -a v" + next_version] if tag_git else []),
        ]
        return manifest

    rel_dir = resolve_home(home) / "releases" / f"v{next_version}"
    manifest_target = rel_dir / "release-manifest.json"
    changelog_target = rel_dir / "CHANGELOG.md"

    atomic_write_json(manifest_target, manifest, mode=0o600, chmod_parent=True)
    if manifest_out is not None:
        atomic_write_json(reject_symlinks(manifest_out), manifest, mode=0o600, chmod_parent=False)

    # Write CHANGELOG.md atomically under <home>/releases/ and optional --changelog-out
    existing_home_cl = changelog_target.read_text(encoding="utf-8") if changelog_target.is_file() else ""
    merged_home_cl = _merge_changelog(existing_home_cl, changelog_section, next_version)
    changelog_target.write_text(merged_home_cl, encoding="utf-8")
    try:
        os.chmod(changelog_target, 0o600)
    except OSError:
        pass

    if changelog_out is not None:
        cl_out = reject_symlinks(changelog_out)
        existing_cl = cl_out.read_text(encoding="utf-8") if cl_out.is_file() else ""
        cl_out.parent.mkdir(parents=True, exist_ok=True)
        cl_out.write_text(_merge_changelog(existing_cl, changelog_section, next_version), encoding="utf-8")

    tag_created = False
    if tag_git:
        tag_name = f"v{next_version}"
        check_tag = subprocess.run(
            ["git", "-C", str(repo_root), "rev-parse", "-q", "--verify", f"refs/tags/{tag_name}"],
            capture_output=True,
            text=True,
            timeout=10,
            check=False,
        )
        if check_tag.returncode == 0:
            raise OperationalError(f"Git 标签 {tag_name} 已存在, 拒绝覆盖")
        tproc = subprocess.run(
            ["git", "-C", str(repo_root), "tag", "-a", tag_name, "-m", f"Release {tag_name}: {(reason or '').strip()}"],
            capture_output=True,
            text=True,
            timeout=10,
            check=False,
        )
        if tproc.returncode != 0:
            raise OperationalError(f"创建 Git 标签失败: {tproc.stderr.strip()}")
        tag_created = True

    manifest["release_manifest_path"] = str(manifest_target)
    manifest["changelog_path"] = str(changelog_out or changelog_target)
    manifest["git_tag_created"] = tag_created
    return manifest


def _split_registry_url(registry: str) -> tuple[str, str, str]:
    """Return (scheme, host_port, project_prefix) from registry string."""
    raw = registry.strip().rstrip("/")
    scheme = ""
    if "://" in raw:
        scheme, raw = raw.split("://", 1)
        scheme = scheme.strip().lower()
    host_port, _, prefix = raw.partition("/")
    if not scheme:
        # Local/IP registries default to http when port is non-443 or loopback; domain registries default to https.
        host_only = host_port.split(":", 1)[0]
        is_ip = all(part.isdigit() for part in host_only.split(".")) and len(host_only.split(".")) == 4
        scheme = "http" if (is_ip or host_only == "localhost") else "https"
    return scheme, host_port, prefix.strip("/")


class _NoHttpsDowngradeRedirectHandler(urllib.request.HTTPRedirectHandler):
    """Refuse https -> http protocol downgrades on HTTP 3xx redirects."""

    def redirect_request(
        self,
        req: urllib.request.Request,
        fp: Any,
        code: int,
        msg: str,
        headers: Any,
        newurl: str,
    ) -> urllib.request.Request | None:
        orig_scheme = urllib.parse.urlparse(req.full_url).scheme.lower()
        next_scheme = urllib.parse.urlparse(newurl).scheme.lower()
        if orig_scheme == "https" and next_scheme != "https":
            raise OperationalError(
                f"Registry v2 安全护栏拒绝协议降级重定向 ({orig_scheme} -> {next_scheme or 'unknown'})"
            )
        return super().redirect_request(req, fp, code, msg, headers, newurl)


class RegistryV2Client:
    """Pure stdlib Docker Registry HTTP API v2 client supporting Basic + Bearer token auth (Harbor & internal)."""

    def __init__(
        self,
        registry: str,
        *,
        username: str = "",
        password: str = "",
        ca_file: str = "",
        timeout: float = 60.0,
    ) -> None:
        self.scheme, self.host, self.prefix = _split_registry_url(registry)
        self.base = f"{self.scheme}://{self.host}"
        self.timeout = timeout
        self._username = username
        self._password = password
        self._basic_auth: str | None = None
        if password:
            raw = base64.b64encode(f"{username}:{password}".encode("utf-8")).decode("ascii")
            self._basic_auth = f"Basic {raw}"
        self._bearer_token: str | None = None

        handlers: list[urllib.request.BaseHandler] = [_NoHttpsDowngradeRedirectHandler()]
        if self.scheme == "https":
            ctx = ssl.create_default_context(cafile=ca_file or None)
            handlers.append(urllib.request.HTTPSHandler(context=ctx))
        self._opener = urllib.request.build_opener(*handlers)

    def _exchange_bearer_token(self, www_auth: str) -> str | None:
        if not www_auth.lower().startswith("bearer "):
            return None
        params = dict(WWW_AUTH_PARAM_RE.findall(www_auth))
        realm = params.get("realm")
        if not realm:
            return None
        realm_scheme = urllib.parse.urlparse(realm).scheme.lower()
        if self.scheme == "https" and realm_scheme != "https":
            raise OperationalError(
                f"Registry v2 安全护栏拒绝通过明文 {realm_scheme or 'unknown'}:// realm 交换认证凭据"
            )
        query: dict[str, str] = {}
        if params.get("service"):
            query["service"] = params["service"]
        if params.get("scope"):
            query["scope"] = params["scope"]
        token_url = realm
        if query:
            sep = "&" if "?" in realm else "?"
            token_url = f"{realm}{sep}{urllib.parse.urlencode(query)}"
        req = urllib.request.Request(token_url, method="GET")
        if self._basic_auth:
            req.add_unredirected_header("Authorization", self._basic_auth)
        try:
            with self._opener.open(req, timeout=self.timeout) as resp:
                data = json.loads(resp.read().decode("utf-8"))
                tok = data.get("token") or data.get("access_token")
                return str(tok) if tok else None
        except OperationalError:
            raise
        except Exception:
            return None

    def request(
        self,
        method: str,
        path_or_url: str,
        *,
        body: bytes | None = None,
        headers: dict[str, str] | None = None,
        retry_auth: bool = True,
    ) -> tuple[int, dict[str, str], bytes]:
        url = path_or_url if path_or_url.startswith(("http://", "https://")) else self.base + path_or_url
        parsed = urllib.parse.urlparse(url)
        req_scheme = parsed.scheme.lower()
        if self.scheme == "https" and req_scheme != "https":
            raise OperationalError(
                f"Registry v2 安全护栏拒绝在 HTTPS 仓库上降级至 {req_scheme or 'unknown'}:// ({parsed.netloc})"
            )
        req = urllib.request.Request(url, data=body, method=method)
        req.add_unredirected_header("Accept", ACCEPT_MANIFEST_TYPES)
        # Never leak credentials to third-party hosts or downgraded schemes!
        if req_scheme == self.scheme and parsed.netloc == self.host:
            if self._bearer_token:
                req.add_unredirected_header("Authorization", f"Bearer {self._bearer_token}")
            elif self._basic_auth:
                req.add_unredirected_header("Authorization", self._basic_auth)
        for k, v in (headers or {}).items():
            req.add_unredirected_header(k, v)

        try:
            with self._opener.open(req, timeout=self.timeout) as resp:
                hdrs = {k.lower(): v for k, v in resp.headers.items()}
                return resp.status, hdrs, resp.read()
        except urllib.error.HTTPError as exc:
            hdrs = {k.lower(): v for k, v in (exc.headers.items() if exc.headers else [])}
            body_bytes = exc.read()
            if exc.code == 401 and retry_auth and "www-authenticate" in hdrs:
                tok = self._exchange_bearer_token(hdrs["www-authenticate"])
                if tok:
                    self._bearer_token = tok
                    return self.request(method, path_or_url, body=body, headers=headers, retry_auth=False)
            return exc.code, hdrs, body_bytes
        except (urllib.error.URLError, OSError) as exc:
            raise OperationalError(f"Registry v2 请求失败 ({method} {self.host}): {exc}") from exc

    def head_manifest(self, repo: str, reference: str) -> tuple[int, str | None, dict[str, str]]:
        status, hdrs, _ = self.request("HEAD", f"/v2/{repo}/manifests/{reference}")
        digest = hdrs.get("docker-content-digest")
        return status, (digest if digest and DIGEST_RE.fullmatch(digest) else None), hdrs

    def get_manifest(self, repo: str, reference: str) -> tuple[int, str | None, str | None, bytes]:
        status, hdrs, body = self.request("GET", f"/v2/{repo}/manifests/{reference}")
        digest = hdrs.get("docker-content-digest")
        if not digest and status == 200 and body:
            digest = f"sha256:{hashlib.sha256(body).hexdigest()}"
        content_type = hdrs.get("content-type")
        return status, digest, content_type, body

    def blob_exists(self, repo: str, digest: str) -> bool:
        status, _, _ = self.request("HEAD", f"/v2/{repo}/blobs/{digest}")
        return status == 200

    def upload_blob(self, repo: str, digest: str, data: bytes) -> None:
        if self.blob_exists(repo, digest):
            return
        status, hdrs, _ = self.request("POST", f"/v2/{repo}/blobs/uploads/")
        if status not in (201, 202):
            raise OperationalError(f"Registry v2 启动 blob 上传失败 ({repo}, HTTP {status})")
        loc = hdrs.get("location")
        if not loc:
            raise OperationalError(f"Registry v2 blob 上传响应缺少 Location 头 ({repo})")
        sep = "&" if "?" in loc else "?"
        put_url = f"{loc}{sep}digest={urllib.parse.quote(digest, safe=':')}"
        pstatus, _, _ = self.request(
            "PUT",
            put_url,
            body=data,
            headers={
                "Content-Type": "application/octet-stream",
                "Content-Length": str(len(data)),
            },
        )
        if pstatus not in (200, 201):
            raise OperationalError(f"Registry v2 上传 blob {digest} 失败 (HTTP {pstatus})")

    def put_manifest(self, repo: str, tag: str, media_type: str, manifest_bytes: bytes) -> str:
        status, hdrs, _ = self.request(
            "PUT",
            f"/v2/{repo}/manifests/{tag}",
            body=manifest_bytes,
            headers={"Content-Type": media_type},
        )
        if status not in (200, 201):
            raise OperationalError(f"Registry v2 推送 manifest {repo}:{tag} 失败 (HTTP {status})")
        returned = hdrs.get("docker-content-digest")
        expected = f"sha256:{hashlib.sha256(manifest_bytes).hexdigest()}"
        if returned and returned != expected:
            raise OperationalError(
                f"Registry v2 返回摘要与本地 manifest 不一致: remote={returned}, local={expected}"
            )
        return returned or expected


def _read_oci_archive(archive_path: Path) -> tuple[str, str, bytes, dict[str, bytes]]:
    """Parse and verify sha256 of an OCI image layout .tar/.tar.gz archive."""
    reject_symlinks(archive_path)
    if not archive_path.is_file():
        raise SafetyGuardError(f"OCI 镜像归档不存在: {archive_path}")

    with tarfile.open(archive_path, "r:*") as tf:
        members = {m.name.lstrip("./"): m for m in tf.getmembers() if m.isfile()}

        def _read_blob(name: str, *, limit: int | None = None) -> bytes:
            m = members.get(name)
            if m is None:
                raise SafetyGuardError(f"OCI 归档缺少文件: {name}")
            if limit is not None and m.size > limit:
                raise SafetyGuardError(f"OCI 元数据超出大小限制: {name}")
            fh = tf.extractfile(m)
            if fh is None:
                raise SafetyGuardError(f"无法读取 OCI 归档成员: {name}")
            with fh:
                return fh.read()

        index_bytes = _read_blob("index.json", limit=MAX_METADATA_BYTES)
        index_doc = json.loads(index_bytes.decode("utf-8"))
        manifests = index_doc.get("manifests") or []
        if not manifests:
            raise SafetyGuardError("OCI index.json 缺少 manifests 条目")
        desc = manifests[0]
        manifest_digest = str(desc.get("digest") or "")
        if not DIGEST_RE.fullmatch(manifest_digest):
            raise SafetyGuardError(f"OCI manifest digest 非法: {manifest_digest!r}")
        manifest_hex = manifest_digest.split(":", 1)[1]
        manifest_bytes = _read_blob(f"blobs/sha256/{manifest_hex}", limit=MAX_METADATA_BYTES)
        actual_manifest_digest = f"sha256:{hashlib.sha256(manifest_bytes).hexdigest()}"
        if actual_manifest_digest != manifest_digest:
            raise SafetyGuardError(
                f"OCI manifest sha256 校验失败: expected={manifest_digest}, actual={actual_manifest_digest}"
            )
        manifest_doc = json.loads(manifest_bytes.decode("utf-8"))
        media_type = str(manifest_doc.get("mediaType") or desc.get("mediaType") or OCI_MANIFEST_MEDIA_TYPE)

        blobs: dict[str, bytes] = {}
        descriptors = []
        if isinstance(manifest_doc.get("config"), dict):
            descriptors.append(manifest_doc["config"])
        descriptors.extend(manifest_doc.get("layers") or [])
        for item in descriptors:
            d = str(item.get("digest") or "")
            if not DIGEST_RE.fullmatch(d):
                raise SafetyGuardError(f"OCI blob digest 非法: {d!r}")
            hex_part = d.split(":", 1)[1]
            data = _read_blob(f"blobs/sha256/{hex_part}")
            if f"sha256:{hashlib.sha256(data).hexdigest()}" != d:
                raise SafetyGuardError(f"OCI blob {d} sha256 完整性校验失败")
            blobs[d] = data

    return manifest_digest, media_type, manifest_bytes, blobs


def _resolve_registry_creds(is_harbor: bool) -> tuple[str, str]:
    if is_harbor:
        user = os.environ.get("CBICTL_HARBOR_USER") or os.environ.get("HARBOR_ROBOT_USER") or ""
        pwd = os.environ.get("CBICTL_HARBOR_PASSWORD") or os.environ.get("HARBOR_ROBOT_PASSWORD") or ""
        return user, pwd
    user = os.environ.get("CBICTL_REGISTRY_USER") or ""
    pwd = os.environ.get("CBICTL_REGISTRY_PASSWORD") or ""
    return user, pwd


def _collect_manifest_tree_from_registry(
    src_client: RegistryV2Client,
    src_repo: str,
    reference: str,
    *,
    fetch_blobs: bool,
) -> tuple[str, str, bytes, list[tuple[str, str, bytes]], dict[str, bytes]]:
    """Fetch a single image manifest OR recursively fetch an OCI Image Index / Docker Manifest List."""
    status, manifest_digest, content_type, manifest_bytes = src_client.get_manifest(src_repo, reference)
    if status != 200 or not manifest_digest:
        raise OperationalError(f"无法从内网私有仓库读取源 manifest {src_repo}:{reference} (HTTP {status})")
    manifest_doc = json.loads(manifest_bytes.decode("utf-8"))
    media_type = str(manifest_doc.get("mediaType") or content_type or OCI_MANIFEST_MEDIA_TYPE).split(";", 1)[0].strip()

    child_manifests: list[tuple[str, str, bytes]] = []
    blobs: dict[str, bytes] = {}

    if isinstance(manifest_doc.get("manifests"), list) and manifest_doc["manifests"]:
        # OCI Image Index / Docker Manifest List (BuildKit/nerdctl multi-arch or provenance attestation index)
        if fetch_blobs:
            for desc in manifest_doc["manifests"]:
                child_digest = str(desc.get("digest") or "")
                if not DIGEST_RE.fullmatch(child_digest):
                    raise OperationalError(f"OCI Image Index 包含非法子 manifest 摘要: {child_digest!r}")
                c_digest, c_mt, c_bytes, sub_children, sub_blobs = _collect_manifest_tree_from_registry(
                    src_client, src_repo, child_digest, fetch_blobs=True
                )
                blobs.update(sub_blobs)
                child_manifests.extend(sub_children)
                child_manifests.append((c_digest, c_mt, c_bytes))
    elif fetch_blobs:
        descs = []
        if isinstance(manifest_doc.get("config"), dict):
            descs.append(manifest_doc["config"])
        descs.extend(manifest_doc.get("layers") or [])
        for item in descs:
            d = str(item.get("digest") or "")
            if not DIGEST_RE.fullmatch(d):
                raise OperationalError(f"源 manifest 包含非法 blob 摘要: {d!r}")
            if d in blobs:
                continue
            bstatus, _, bbytes = src_client.request("GET", f"/v2/{src_repo}/blobs/{d}")
            if bstatus != 200:
                raise OperationalError(f"从内网仓库读取 blob {d} 失败 (HTTP {bstatus})")
            if f"sha256:{hashlib.sha256(bbytes).hexdigest()}" != d:
                raise OperationalError(f"内网仓库 blob {d} sha256 校验失败")
            blobs[d] = bbytes

    return manifest_digest, media_type, manifest_bytes, child_manifests, blobs


def run_publish(
    *,
    home: Path,
    env_name: str | None,
    target: str,
    component: str,
    internal_registry: str,
    harbor_registry: str,
    harbor_project_id: int,
    tag: str,
    dest_tag: str | None = None,
    archive: Path | None,
    ca_file: str,
    force: bool,
    yes: bool,
    dry_run: bool,
    reason: str | None,
    known_secrets: Iterable[str] = (),
) -> dict[str, Any]:
    """Publish OCI archive or replicate internal registry image (including OCI Image Index) to Harbor."""
    if target not in ("internal", "harbor", "both"):
        raise SafetyGuardError(f"--target 仅支持 internal|harbor|both, 当前值: {target!r}")
    tag_clean = validate_image_tag(tag)
    push_tag = validate_image_tag(dest_tag) if dest_tag else tag_clean
    comp_clean = validate_image_prefix(component)

    is_dry = validate_mutation_flags(
        yes=yes,
        dry_run=dry_run,
        reason=reason,
        action_label=f"cbictl publish ({target})",
    )

    int_reg_clean = validate_private_registry(internal_registry)
    harbor_reg_clean = validate_private_registry(harbor_registry)

    targets_to_push: list[tuple[str, str, bool]] = []
    if target in ("internal", "both"):
        targets_to_push.append(("internal", int_reg_clean, False))
    if target in ("harbor", "both"):
        targets_to_push.append(("harbor", harbor_reg_clean, True))

    child_manifests: list[tuple[str, str, bytes]] = []
    if archive is not None:
        manifest_digest, media_type, manifest_bytes, blobs = _read_oci_archive(archive)
        source_mode = "oci_archive"
    else:
        if target == "internal":
            raise SafetyGuardError("推送至 internal 仓库需要提供 --archive <oci.tar.gz> (本地构建请使用 cbictl build)")
        src_user, src_pwd = _resolve_registry_creds(is_harbor=False)
        src_client = RegistryV2Client(int_reg_clean, username=src_user, password=src_pwd, ca_file=ca_file)
        src_repo = f"{src_client.prefix}/{comp_clean}" if src_client.prefix else f"{DEFAULT_IMAGE_PREFIX}/{comp_clean}"
        manifest_digest, media_type, manifest_bytes, child_manifests, blobs = _collect_manifest_tree_from_registry(
            src_client, src_repo, tag_clean, fetch_blobs=(not is_dry)
        )
        source_mode = "internal_registry_v2"

    results: list[dict[str, Any]] = []
    for target_name, reg_addr, is_harbor in targets_to_push:
        user, pwd = _resolve_registry_creds(is_harbor=is_harbor)
        if is_harbor and not is_dry and not pwd:
            raise SafetyGuardError(
                "推送 Harbor 需要通过环境变量提供凭据 CBICTL_HARBOR_USER / CBICTL_HARBOR_PASSWORD "
                "(或 HARBOR_ROBOT_USER / HARBOR_ROBOT_PASSWORD)"
            )
        client = RegistryV2Client(reg_addr, username=user, password=pwd, ca_file=ca_file)
        repo = f"{client.prefix}/{comp_clean}" if client.prefix else f"{DEFAULT_IMAGE_PREFIX}/{comp_clean}"
        remote_status, remote_digest, _ = client.head_manifest(repo, push_tag)

        if is_dry:
            results.append(
                {
                    "target": target_name,
                    "registry": reg_addr,
                    **({"project_id": harbor_project_id} if is_harbor else {}),
                    "repository": repo,
                    "tag": push_tag,
                    "expected_digest": manifest_digest,
                    "remote_status": remote_status,
                    "remote_digest": remote_digest,
                    "tag_existed_same_digest": remote_digest == manifest_digest,
                    "pushed": False,
                }
            )
            continue

        if remote_status == 200 and remote_digest == manifest_digest:
            results.append(
                {
                    "target": target_name,
                    "registry": reg_addr,
                    **({"project_id": harbor_project_id} if is_harbor else {}),
                    "repository": repo,
                    "tag": push_tag,
                    "manifest_digest": manifest_digest,
                    "idempotent": True,
                    "pushed": False,
                    "verified": True,
                }
            )
            continue
        if remote_status == 200 and remote_digest and remote_digest != manifest_digest and not force:
            raise SafetyGuardError(
                f"{repo}:{push_tag} 远端已存在不同摘要 ({remote_digest} != {manifest_digest}); 覆盖需显式传 --force"
            )

        for digest, blob_bytes in blobs.items():
            client.upload_blob(repo, digest, blob_bytes)
        for c_digest, c_mt, c_bytes in child_manifests:
            client.put_manifest(repo, c_digest, c_mt, c_bytes)
        pushed_digest = client.put_manifest(repo, push_tag, media_type, manifest_bytes)
        v_status, v_digest, _ = client.head_manifest(repo, push_tag)
        verified = v_status == 200 and v_digest == pushed_digest == manifest_digest
        if not verified:
            raise OperationalError(
                f"推送后 Registry v2 摘要校验失败 ({repo}:{push_tag}): remote={v_digest}, expected={manifest_digest}"
            )
        results.append(
            {
                "target": target_name,
                "registry": reg_addr,
                **({"project_id": harbor_project_id} if is_harbor else {}),
                "repository": repo,
                "tag": push_tag,
                "manifest_digest": pushed_digest,
                "blob_count": len(blobs),
                "child_manifest_count": len(child_manifests),
                "idempotent": False,
                "pushed": True,
                "verified": True,
            }
        )

    receipt: dict[str, Any] = {
        "schema_version": PUBLISH_RECEIPT_SCHEMA,
        "timestamp": utc_now_iso(),
        "operator": detect_operator(),
        "env": env_name,
        "source_mode": source_mode,
        "component": comp_clean,
        "source_tag": tag_clean,
        "tag": push_tag,
        "manifest_digest": manifest_digest,
        "dry_run": is_dry,
        "reason": redact_text((reason or "").strip() or ("dry-run preview" if is_dry else ""), known_secrets),
        "github_artifact_upload": False,
        "github_repo_variables_used": False,
        "targets": results,
    }
    if not is_dry:
        pub_dir = resolve_home(home) / "releases" / "publish-receipts"
        stamp = receipt["timestamp"].replace(":", "").replace("-", "")
        out = pub_dir / f"{stamp}-{comp_clean}-{push_tag}-publish-receipt-v1.json"
        atomic_write_json(out, receipt, mode=0o600, chmod_parent=True)
        receipt["receipt_path"] = str(out)
    return receipt
