#!/usr/bin/env python3
"""Static guardrail scanner: prevent production data leakage and domain backflow."""

from __future__ import annotations

import argparse
import ast
import json
import os
import posixpath
import re
import subprocess
import sys
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Sequence

REPO_ROOT = Path(__file__).resolve().parents[1]

ALL_CODE_ROOTS = (
    "packages",
    "apps",
    "services",
    "domains",
    "db/migrations",
    "db/domain-migrations",
    "policies/cerbos",
    "scripts",
    "api",
    "deploy",
    "infra",
)
CORE_PILLAR_ROOTS = (
    "packages/contracts",
    "packages/i18n",
    "packages/logs",
    "packages/notifications",
    "packages/ui-kit",
    "packages/bi-shell",
    "packages/app-shell",
    "packages/analytics-core",
    "packages/platform-core",
    "packages/mcp-bridge",
    "packages/feishu-bitable",
    "apps",
    "services/etl-core",
    "services/pipeline/src",
    "db/migrations",
    "db/domain-migrations",
    "policies/cerbos",
)

PIPELINE_COMPOSITION_ROOT = "services/pipeline/src/pipeline/domain_registry.py"
COMPOSITION_ROOTS = frozenset(
    (
        PIPELINE_COMPOSITION_ROOT,
        "apps/api/src/domain-registry.ts",
        "apps/web/src/domain-registry.ts",
    )
)
APP_COMPOSITION_MANIFESTS = frozenset(
    (
        "apps/api/package.json",
        "apps/web/package.json",
    )
)
SELF_SCANNER_TEST_PATH = "services/etl-core/tests/test_boundary_scanner.py"

SCAN_EXTS = {
    ".ts",
    ".tsx",
    ".js",
    ".jsx",
    ".mjs",
    ".cjs",
    ".py",
    ".css",
    ".json",
    ".yaml",
    ".yml",
    ".html",
    ".sql",
    ".conf",
    ".sh",
    ".toml",
}
SCAN_EXACT_NAMES = frozenset(("Dockerfile", "cbictl"))
SCAN_NAME_PREFIXES = ("Dockerfile.",)
JS_TS_EXTS = {".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"}
PKG_DEP_SECTIONS = ("dependencies", "devDependencies", "peerDependencies", "optionalDependencies")

SKIP_DIRS = frozenset((".git", "node_modules", "dist", ".turbo", ".venv", "__pycache__", ".pytest_cache"))
SKIP_REL_DIRS = frozenset(("api/_bundle", "api/_duckdb"))
FORBIDDEN_TRACKED_DATA_PATHS = (
    "api/_lakehouse",
    "sandbox/feishu-bitable/data",
    "domains/_template/etl/data",
)
FORBIDDEN_TRACKED_DATA_EXTS = frozenset(
    (
        ".parquet",
        ".csv",
        ".tsv",
        ".xlsx",
        ".xls",
        ".duckdb",
        ".sqlite",
        ".db",
    )
)
FORBIDDEN_DOMAIN_ETL_DATA_RE = re.compile(r"^domains/[^/]+/etl/data(?:/|$)")
REAL_FEISHU_OPEN_ID_RE = re.compile(r"\bou_[0-9a-fA-F]{32}\b")
BINARY_EXTS = frozenset(
    (
        ".png",
        ".jpg",
        ".jpeg",
        ".gif",
        ".webp",
        ".ico",
        ".woff",
        ".woff2",
        ".wasm",
        ".parquet",
        ".pdf",
        ".zip",
        ".gz",
        ".duckdb",
        ".sqlite",
        ".db",
    )
)
FORBIDDEN_DATASET_FILENAME = "bi-dataset" + ".json"
FORBIDDEN_DATA_REFS = ("research" + "-tmp", FORBIDDEN_DATASET_FILENAME)
LOCAL_PATH_PATTERNS = (
    re.compile(r"/Users/[a-zA-Z0-9_.-]+"),
    re.compile(r"/home/[a-zA-Z0-9_.-]+"),
    re.compile(r"/var/folders/[a-zA-Z0-9_.-]+"),
)
def _decode_codepoints(*codes: int) -> str:
    return "".join(chr(c) for c in codes)


FORBIDDEN_CORE_TERMS = (
    "0.01 rmb",
    _decode_codepoints(122, 104, 105, 121, 117, 97, 110, 46, 108, 105, 110),
    "exp_labor_cost",
    "coll_actual",
    "period_expense",
    "rule_opportunity",
    "rule_contract",
    "dwd_cashflow_ledger",
    "cashflow_item",
    "cashflow",
    _decode_codepoints(105, 98, 103),
    "saas",
    _decode_codepoints(20135, 30740, 38598, 22242),
    _decode_codepoints(28192, 36947, 21512, 20316, 37096),
    "提前入场",
)
FORBIDDEN_TEMPLATE_EXTRA_TERMS = (
    "gate5_reconciliation",
    "run_gate5_reconciliation",
    "sandbox/feishu-bitable",
    "<= 0.01",
)

_STATIC_FROM_RE = re.compile(
    r"(?:^|[;\n}])\s*(?:import|export)\s+(?:type\s+)?[^;'\"`]*?\bfrom\s*(['\"`])([^'\"`]+)\1",
    re.MULTILINE,
)
_SIDE_EFFECT_IMPORT_RE = re.compile(
    r"(?:^|[;\n}])\s*import\s*(['\"`])([^'\"`]+)\1",
    re.MULTILINE,
)
_DYNAMIC_IMPORT_RE = re.compile(r"\bimport\s*\(\s*(['\"`])([^'\"`]+)\1\s*(?:,|\))")
_REQUIRE_RE = re.compile(r"\brequire\s*\(\s*(['\"`])([^'\"`]+)\1\s*(?:,|\))")
_REGEX_PRECEDING_KEYWORDS = frozenset(
    ("return", "throw", "case", "typeof", "void", "delete", "in", "of", "await", "yield", "else", "do")
)
_PY_FALLBACK_IMPORT_RE = re.compile(
    r"^\s*(?:from|import)\s+(domains(?:\.[a-zA-Z0-9_]+)*)",
    re.MULTILINE,
)
_PY_FALLBACK_DYNAMIC_RE = re.compile(
    r"""(?:import_module|__import__)\s*\(\s*(['"])([^'"]+)\1"""
)


@dataclass(frozen=True)
class ScanReport:
    violations: list[str]
    scanned_files: int

    def to_dict(self) -> dict[str, Any]:
        return {
            "ok": len(self.violations) == 0,
            "scanned_files": self.scanned_files,
            "violations": list(self.violations),
        }


def _is_scannable_file(path: Path) -> bool:
    if path.suffix.lower() in SCAN_EXTS:
        return True
    name = path.name
    return name in SCAN_EXACT_NAMES or name.startswith(SCAN_NAME_PREFIXES)


def _iter_files(repo_root: Path, rel_roots: tuple[str, ...]) -> list[Path]:
    out: list[Path] = []
    seen: set[Path] = set()
    for rel in rel_roots:
        base = repo_root / rel
        if not base.exists():
            continue
        if base.is_file():
            if _is_scannable_file(base) and base not in seen:
                seen.add(base)
                out.append(base)
            continue
        for dirpath, dirnames, filenames in os.walk(base):
            dir_path = Path(dirpath)
            dirnames[:] = sorted(
                d
                for d in dirnames
                if d not in SKIP_DIRS
                and (dir_path / d).relative_to(repo_root).as_posix() not in SKIP_REL_DIRS
            )
            for fname in sorted(filenames):
                p = dir_path / fname
                if _is_scannable_file(p) and p not in seen:
                    seen.add(p)
                    out.append(p)
    return sorted(out)


def _check_forbidden_legacy_artifacts(root: Path, violations: list[str]) -> None:
    legacy_src = root / "src"
    if os.path.lexists(legacy_src):
        violations.append("[legacy-root-src] src/: legacy root prototype path must not exist")

    for dirpath, dirnames, filenames in os.walk(root):
        dir_path = Path(dirpath)
        kept_dirs: list[str] = []
        for dname in sorted(dirnames):
            if dname in SKIP_DIRS:
                continue
            if dname.lower() == FORBIDDEN_DATASET_FILENAME:
                rel = (dir_path / dname).relative_to(root).as_posix()
                violations.append(
                    f"[legacy-dataset-file] {rel}: forbidden dataset artifact '{FORBIDDEN_DATASET_FILENAME}' must not exist"
                )
                continue
            kept_dirs.append(dname)
        dirnames[:] = kept_dirs
        for fname in sorted(filenames):
            if fname.lower() == FORBIDDEN_DATASET_FILENAME:
                rel = (dir_path / fname).relative_to(root).as_posix()
                violations.append(
                    f"[legacy-dataset-file] {rel}: forbidden dataset artifact '{FORBIDDEN_DATASET_FILENAME}' must not exist"
                )


def _has_git_marker(root: Path) -> bool:
    git_entry = root / ".git"
    if not os.path.lexists(git_entry):
        return False
    if os.path.islink(git_entry) or git_entry.is_file():
        return True
    if git_entry.is_dir():
        return any(
            os.path.lexists(git_entry / marker)
            for marker in ("HEAD", "objects", "refs", "config")
        )
    return True


def _is_forbidden_tracked_data_path(rel: str) -> bool:
    for prefix in FORBIDDEN_TRACKED_DATA_PATHS:
        if rel == prefix or rel.startswith(f"{prefix}/"):
            return True
    if FORBIDDEN_DOMAIN_ETL_DATA_RE.match(rel):
        return True
    return Path(rel).suffix.lower() in FORBIDDEN_TRACKED_DATA_EXTS


def _list_tracked_paths(root: Path, pathspecs: Sequence[str] = ()) -> list[str]:
    cmd = ["git", "-C", str(root), "ls-files", "-z"]
    if pathspecs:
        cmd.extend(["--", *pathspecs])
    proc = subprocess.run(cmd, capture_output=True, timeout=15)
    if proc.returncode != 0:
        err = proc.stderr.decode("utf-8", errors="ignore").strip()
        raise RuntimeError(f"git ls-files failed ({proc.returncode}): {err}")
    entries = [chunk.decode("utf-8", errors="surrogateescape") for chunk in proc.stdout.split(b"\x00")]
    return sorted(e for e in entries if e)


def _is_text_file(path: Path) -> bool:
    if path.suffix.lower() in BINARY_EXTS:
        return False
    try:
        with path.open("rb") as fh:
            sample = fh.read(8192)
    except OSError:
        return False
    return b"\x00" not in sample


def _check_git_tracked_guardrails(root: Path, violations: list[str]) -> set[str]:
    if not _has_git_marker(root):
        return set()

    try:
        proc = subprocess.run(
            ["git", "-C", str(root), "rev-parse", "--show-toplevel"],
            capture_output=True,
            text=True,
            timeout=10,
        )
    except (OSError, subprocess.SubprocessError) as exc:
        violations.append(f"[git-check-error] git rev-parse failed: {exc}")
        return set()

    if proc.returncode != 0:
        err = proc.stderr.strip() or f"exit {proc.returncode}"
        violations.append(f"[git-check-error] git rev-parse failed: {err}")
        return set()

    toplevel = proc.stdout.strip()
    try:
        if not toplevel or Path(toplevel).resolve() != root.resolve():
            violations.append(
                f"[git-check-error] git toplevel mismatch: expected {root.resolve()}, got {toplevel!r}"
            )
            return set()
    except OSError as exc:
        violations.append(f"[git-check-error] failed to resolve git toplevel: {exc}")
        return set()

    try:
        tracked_all = _list_tracked_paths(root)
    except (OSError, subprocess.SubprocessError, RuntimeError) as exc:
        violations.append(f"[git-check-error] {exc}")
        return set()

    scanned_rel: set[str] = set()
    for rel in tracked_all:
        if _is_forbidden_tracked_data_path(rel):
            violations.append(
                f"[tracked-data-blob] {rel}: data directory or tabular/lakehouse blob must not be committed to git"
            )
        parts = Path(rel).parts
        if any(part in SKIP_DIRS for part in parts):
            continue
        if any(rel == skip or rel.startswith(f"{skip}/") for skip in SKIP_REL_DIRS):
            continue
        full_path = root / rel
        if full_path.is_symlink() or not full_path.is_file():
            continue
        if not _is_text_file(full_path):
            continue
        scanned_rel.add(rel)
        text = full_path.read_text(encoding="utf-8", errors="ignore")
        if REAL_FEISHU_OPEN_ID_RE.search(text):
            violations.append(
                f"[pii-open-id] {rel}: potential real 32-hex Feishu open_id detected"
            )
    return scanned_rel


def _scan_js_ts_code(text: str, pos: int = 0, *, stop_on_close_brace: bool = False) -> tuple[str, int]:
    out: list[str] = []
    n = len(text)
    regex_allowed = True

    while pos < n:
        ch = text[pos]
        if stop_on_close_brace and ch == "}":
            return "".join(out), pos

        if ch == "/" and pos + 1 < n and text[pos + 1] == "/":
            pos += 2
            while pos < n and text[pos] != "\n":
                pos += 1
            if pos < n and text[pos] == "\n":
                out.append("\n")
                pos += 1
            continue

        if ch == "/" and pos + 1 < n and text[pos + 1] == "*":
            pos += 2
            out.append(" ")
            while pos < n:
                if text[pos] == "*" and pos + 1 < n and text[pos + 1] == "/":
                    pos += 2
                    break
                if text[pos] == "\n":
                    out.append("\n")
                pos += 1
            continue

        if ch in ("'", '"'):
            quote = ch
            out.append(ch)
            pos += 1
            while pos < n:
                c = text[pos]
                out.append(c)
                pos += 1
                if c == "\\" and pos < n:
                    out.append(text[pos])
                    pos += 1
                elif c == quote:
                    break
            regex_allowed = False
            continue

        if ch == "`":
            out.append("`")
            pos += 1
            while pos < n:
                c = text[pos]
                if c == "\\" and pos + 1 < n:
                    out.append(c)
                    out.append(text[pos + 1])
                    pos += 2
                elif c == "$" and pos + 1 < n and text[pos + 1] == "{":
                    out.append("${")
                    pos += 2
                    inner, pos = _scan_js_ts_code(text, pos, stop_on_close_brace=True)
                    out.append(inner)
                    if pos < n and text[pos] == "}":
                        out.append("}")
                        pos += 1
                elif c == "`":
                    out.append("`")
                    pos += 1
                    break
                else:
                    out.append(c)
                    pos += 1
            regex_allowed = False
            continue

        if ch == "/" and regex_allowed:
            out.append("/")
            pos += 1
            in_char_class = False
            while pos < n:
                c = text[pos]
                out.append(c)
                pos += 1
                if c == "\\" and pos < n:
                    out.append(text[pos])
                    pos += 1
                elif c == "[":
                    in_char_class = True
                elif c == "]":
                    in_char_class = False
                elif c == "/" and not in_char_class:
                    break
                elif c == "\n":
                    break
            regex_allowed = False
            continue

        if ch.isalpha() or ch in "_$":
            start = pos
            pos += 1
            while pos < n and (text[pos].isalnum() or text[pos] in "_$"):
                pos += 1
            word = text[start:pos]
            out.append(word)
            regex_allowed = word in _REGEX_PRECEDING_KEYWORDS
            continue

        if ch.isspace():
            out.append(ch)
            pos += 1
            continue

        out.append(ch)
        pos += 1
        if ch in ")]":
            regex_allowed = False
        elif ch in "([{:;,=!&|?~^+-*%<>}":
            regex_allowed = True
        else:
            regex_allowed = False

    return "".join(out), pos


def _strip_js_ts_comments(text: str) -> str:
    stripped, _ = _scan_js_ts_code(text)
    return stripped


def _extract_js_ts_specifiers(text: str) -> list[str]:
    cleaned = _strip_js_ts_comments(text)
    specs: list[str] = []
    for pat in (_STATIC_FROM_RE, _SIDE_EFFECT_IMPORT_RE, _DYNAMIC_IMPORT_RE, _REQUIRE_RE):
        for match in pat.finditer(cleaned):
            specs.append(match.group(2))
    return specs


def _string_from_ast_expr(node: ast.AST) -> str | None:
    if isinstance(node, ast.Constant) and isinstance(node.value, str):
        return node.value
    if isinstance(node, ast.JoinedStr):
        parts: list[str] = []
        for val in node.values:
            if isinstance(val, ast.Constant) and isinstance(val.value, str):
                parts.append(val.value)
            else:
                parts.append("{}")
        return "".join(parts)
    if isinstance(node, ast.BinOp) and isinstance(node.op, ast.Add):
        left = _string_from_ast_expr(node.left)
        right = _string_from_ast_expr(node.right)
        if left is not None and right is not None:
            return left + right
    return None


def _resolve_import_module_target(mod_name: str, package_name: str | None, rel: str) -> str:
    if not mod_name.startswith("."):
        return mod_name
    dots = len(mod_name) - len(mod_name.lstrip("."))
    remainder = mod_name.lstrip(".")
    if package_name:
        pkg_parts = package_name.split(".")
        up = max(0, dots - 1)
        base_parts = pkg_parts[: len(pkg_parts) - up] if up <= len(pkg_parts) else []
        if remainder:
            base_parts.extend(remainder.split("."))
        return ".".join(base_parts)
    return _resolve_relative_python_module(rel, dots, remainder or None)


def _resolve_relative_python_module(rel: str, level: int, module: str | None) -> str:
    pkg_parts = list(Path(rel).parent.parts)
    up = max(0, level - 1)
    if up > len(pkg_parts):
        base_parts: list[str] = []
    elif up > 0:
        base_parts = pkg_parts[: len(pkg_parts) - up]
    else:
        base_parts = pkg_parts
    if module:
        base_parts.extend(module.split("."))
    return ".".join(base_parts)


def _extract_python_imports(text: str, rel: str) -> list[str]:
    modules: list[str] = []
    try:
        tree = ast.parse(text, filename=rel)
    except SyntaxError:
        for pat in (_PY_FALLBACK_IMPORT_RE, _PY_FALLBACK_DYNAMIC_RE):
            for match in pat.finditer(text):
                modules.append(match.group(1) if pat is _PY_FALLBACK_IMPORT_RE else match.group(2))
        return modules

    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                modules.append(alias.name)
        elif isinstance(node, ast.ImportFrom):
            if node.level == 0:
                if node.module:
                    modules.append(node.module)
            else:
                resolved_base = _resolve_relative_python_module(rel, node.level, node.module)
                if node.module:
                    modules.append(resolved_base)
                else:
                    for alias in node.names:
                        modules.append(f"{resolved_base}.{alias.name}" if resolved_base else alias.name)
        elif isinstance(node, ast.Call):
            callee = node.func
            is_import_module = (
                (isinstance(callee, ast.Attribute) and callee.attr == "import_module")
                or (isinstance(callee, ast.Name) and callee.id == "import_module")
            )
            is_dunder_import = (
                (isinstance(callee, ast.Attribute) and callee.attr == "__import__")
                or (isinstance(callee, ast.Name) and callee.id == "__import__")
            )
            if is_import_module or is_dunder_import:
                target_node: ast.AST | None = None
                package_node: ast.AST | None = None
                if node.args:
                    target_node = node.args[0]
                    if is_import_module and len(node.args) >= 2:
                        package_node = node.args[1]
                for kw in node.keywords:
                    if kw.arg == "name" and target_node is None:
                        target_node = kw.value
                    elif is_import_module and kw.arg == "package" and package_node is None:
                        package_node = kw.value
                if target_node is not None:
                    mod_name = _string_from_ast_expr(target_node)
                    if mod_name:
                        pkg_name = (
                            _string_from_ast_expr(package_node)
                            if package_node is not None
                            else None
                        )
                        modules.append(_resolve_import_module_target(mod_name, pkg_name, rel))
    return modules


def _resolve_ts_specifier_repo_path(rel_file: str, specifier: str) -> str | None:
    if not specifier.startswith("."):
        return None
    rel_dir = posixpath.dirname(rel_file)
    return posixpath.normpath(posixpath.join(rel_dir, specifier))


def _is_domain_import_specifier(rel_file: str, specifier: str) -> bool:
    if specifier.startswith("@local-bi/domain-"):
        return True
    if specifier == "domains" or specifier.startswith("domains/") or "/domains/" in specifier:
        return True
    resolved = _resolve_ts_specifier_repo_path(rel_file, specifier)
    if resolved is not None and (resolved == "domains" or resolved.startswith("domains/")):
        return True
    return False


def _is_python_domain_import(module_name: str) -> bool:
    return module_name == "domains" or module_name.startswith("domains.")


def _discover_domain_aliases(repo_root: Path) -> dict[str, set[str]]:
    domains_dir = repo_root / "domains"
    aliases: dict[str, set[str]] = {}
    if not domains_dir.is_dir():
        return aliases

    for entry in sorted(domains_dir.iterdir()):
        if not entry.is_dir() or entry.name.startswith(".") or entry.name == "__pycache__":
            continue
        name = entry.name
        pkg_aliases = {f"@local-bi/domain-{name}"}
        if name == "_template":
            pkg_aliases.add("@local-bi/domain-template")
        pkg_json = entry / "package.json"
        if pkg_json.is_file():
            try:
                parsed = json.loads(pkg_json.read_text(encoding="utf-8"))
                pkg_name = parsed.get("name")
                if isinstance(pkg_name, str) and pkg_name.strip():
                    pkg_aliases.add(pkg_name.strip())
            except (OSError, json.JSONDecodeError):
                pass
        aliases[name] = pkg_aliases
    return aliases


def _check_forbidden_terms_in_text(
    rel: str,
    text: str,
    terms: Sequence[str],
    *,
    category: str,
    violations: list[str],
) -> None:
    lowered = text.lower()
    for term in terms:
        if term in lowered:
            violations.append(f"[{category}] {rel}: forbidden term '{term}'")


def scan_repository(repo_root: Path | None = None) -> ScanReport:
    root = (repo_root or REPO_ROOT).resolve()
    violations: list[str] = []

    # 0) Fail on legacy root prototype directory or forbidden legacy dataset file anywhere in repo
    _check_forbidden_legacy_artifacts(root, violations)

    # 0b) In git repositories, forbid tracked data blobs and real 32-hex Feishu open_ids
    git_scanned_rels = _check_git_tracked_guardrails(root, violations)

    all_files = _iter_files(root, ALL_CODE_ROOTS)

    # 1) Zero reference to forbidden data fixtures, zero bare local paths across all architecture code
    for file_path in all_files:
        rel = file_path.relative_to(root).as_posix()
        text = file_path.read_text(encoding="utf-8", errors="ignore")
        lowered = text.lower()
        for ref in FORBIDDEN_DATA_REFS:
            if ref in lowered:
                violations.append(f"[data-leakage] {rel}: forbidden reference '{ref}'")
        for pat in LOCAL_PATH_PATTERNS:
            if pat.search(text):
                violations.append(f"[local-path] {rel}: bare machine path matches {pat.pattern}")
        if rel not in git_scanned_rels and REAL_FEISHU_OPEN_ID_RE.search(text):
            violations.append(
                f"[pii-open-id] {rel}: potential real 32-hex Feishu open_id detected"
            )

    # 2) Core pillars: zero business vocabulary and zero reverse imports of domains/*
    for file_path in _iter_files(root, CORE_PILLAR_ROOTS):
        rel = file_path.relative_to(root).as_posix()
        if rel in COMPOSITION_ROOTS:
            continue

        text = file_path.read_text(encoding="utf-8", errors="ignore")
        suffix = file_path.suffix.lower()

        is_app_manifest = rel in APP_COMPOSITION_MANIFESTS
        parsed_pkg: dict[str, Any] | None = None
        if file_path.name == "package.json":
            try:
                raw_pkg = json.loads(text)
            except json.JSONDecodeError as exc:
                violations.append(f"[core-pkg-invalid-json] {rel}: invalid package.json ({exc})")
                raw_pkg = None
            if raw_pkg is not None and not isinstance(raw_pkg, dict):
                violations.append(f"[core-pkg-invalid-json] {rel}: package.json root must be a JSON object")
            elif isinstance(raw_pkg, dict):
                parsed_pkg = raw_pkg

        # Check forbidden business vocabulary (excluding boundary scanner test's own negative fixtures)
        if rel != SELF_SCANNER_TEST_PATH:
            _check_forbidden_terms_in_text(
                rel,
                text,
                FORBIDDEN_CORE_TERMS,
                category="core-business-term",
                violations=violations,
            )

        # Check reverse imports by language
        if suffix in JS_TS_EXTS:
            for spec in _extract_js_ts_specifiers(text):
                if _is_domain_import_specifier(rel, spec):
                    violations.append(f"[core-backflow] {rel}: core file imports domain '{spec}'")
        elif suffix == ".py":
            for mod in _extract_python_imports(text, rel):
                if _is_python_domain_import(mod):
                    violations.append(f"[core-backflow] {rel}: core file imports domain '{mod}'")
        elif parsed_pkg is not None:
            for section in PKG_DEP_SECTIONS:
                deps = parsed_pkg.get(section)
                if not isinstance(deps, dict):
                    continue
                for dep, ver in deps.items():
                    if (
                        is_app_manifest
                        and section == "dependencies"
                        and isinstance(dep, str)
                        and dep.startswith("@local-bi/domain-")
                        and ver == "workspace:*"
                    ):
                        continue
                    if (isinstance(dep, str) and dep.startswith("@local-bi/domain-")) or (
                        isinstance(ver, str) and "domains/" in ver
                    ):
                        violations.append(f"[core-pkg-dep] {rel}: forbidden dependency '{dep}'")

    # 3) Domain independence & _template boundary hygiene
    domain_aliases = _discover_domain_aliases(root)
    for file_path in _iter_files(root, ("domains",)):
        rel = file_path.relative_to(root).as_posix()
        parts = Path(rel).parts
        if len(parts) < 2:
            continue
        current_domain = parts[1]
        text = file_path.read_text(encoding="utf-8", errors="ignore")
        suffix = file_path.suffix.lower()

        # Strict platform-vs-bi-boundary guard on domains/_template/
        if current_domain == "_template":
            is_template_test = len(parts) >= 3 and parts[2] == "tests"
            if is_template_test:
                # Template tests may negatively assert absence of legacy hooks by name,
                # while still banning all accounting, sandbox, and business vocabulary.
                template_terms = (
                    *FORBIDDEN_CORE_TERMS,
                    "sandbox/feishu-bitable",
                    "<= 0.01",
                )
            else:
                template_terms = (*FORBIDDEN_CORE_TERMS, *FORBIDDEN_TEMPLATE_EXTRA_TERMS)
            _check_forbidden_terms_in_text(
                rel,
                text,
                template_terms,
                category="template-boundary",
                violations=violations,
            )

        other_domains = {d for d in domain_aliases if d != current_domain}

        if suffix in JS_TS_EXTS:
            for spec in _extract_js_ts_specifiers(text):
                # Package alias import of another domain
                matched_other = False
                for other in other_domains:
                    if any(
                        spec == alias or spec.startswith(f"{alias}/")
                        for alias in domain_aliases[other]
                    ):
                        violations.append(
                            f"[domain-cross-import] {rel}: imports other domain package '{spec}'"
                        )
                        matched_other = True
                        break
                if (
                    not matched_other
                    and spec.startswith("@local-bi/domain-")
                    and not any(
                        spec == alias or spec.startswith(f"{alias}/")
                        for alias in domain_aliases.get(current_domain, ())
                    )
                ):
                    violations.append(
                        f"[domain-cross-import] {rel}: imports foreign domain package '{spec}'"
                    )
                # Relative or explicit path import pointing into another domain directory
                resolved = _resolve_ts_specifier_repo_path(rel, spec)
                if resolved is not None and resolved.startswith("domains/"):
                    target_parts = Path(resolved).parts
                    if len(target_parts) >= 2 and target_parts[1] != current_domain:
                        violations.append(
                            f"[domain-cross-import] {rel}: relative import '{spec}' targets domains/{target_parts[1]}"
                        )
                elif "domains/" in spec:
                    for other in other_domains:
                        if f"domains/{other}" in spec:
                            violations.append(
                                f"[domain-cross-import] {rel}: path import '{spec}' targets domains/{other}"
                            )
        elif suffix == ".py":
            for mod in _extract_python_imports(text, rel):
                if mod.startswith("domains."):
                    mod_parts = mod.split(".")
                    if len(mod_parts) >= 2 and mod_parts[1] != current_domain:
                        violations.append(
                            f"[domain-cross-import] {rel}: python import '{mod}' targets domains.{mod_parts[1]}"
                        )
        elif file_path.name == "package.json":
            try:
                pkg = json.loads(text)
            except json.JSONDecodeError as exc:
                violations.append(f"[domain-pkg-invalid-json] {rel}: invalid package.json ({exc})")
                pkg = None
            if pkg is not None and not isinstance(pkg, dict):
                violations.append(f"[domain-pkg-invalid-json] {rel}: package.json root must be a JSON object")
            elif isinstance(pkg, dict):
                for section in PKG_DEP_SECTIONS:
                    deps = pkg.get(section)
                    if not isinstance(deps, dict):
                        continue
                    for dep, ver in deps.items():
                        if isinstance(dep, str) and dep.startswith("@local-bi/domain-"):
                            if not any(
                                dep == alias for alias in domain_aliases.get(current_domain, ())
                            ):
                                violations.append(
                                    f"[domain-cross-import] {rel}: forbidden dependency '{dep}'"
                                )
                        if isinstance(ver, str) and "domains/" in ver:
                            for other in other_domains:
                                if f"domains/{other}" in ver:
                                    violations.append(
                                        f"[domain-cross-import] {rel}: forbidden path dependency '{dep}: {ver}'"
                                    )

    return ScanReport(violations=violations, scanned_files=len(all_files))


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Static guardrail scanner: prevent production data leakage and domain backflow."
    )
    parser.add_argument(
        "--repo-root",
        type=Path,
        default=None,
        help="Repository root directory to scan (defaults to current repository).",
    )
    parser.add_argument(
        "--json",
        action="store_true",
        help="Emit scan report as JSON.",
    )
    args = parser.parse_args(list(argv) if argv is not None else None)

    report = scan_repository(args.repo_root)

    if args.json:
        print(json.dumps(report.to_dict(), ensure_ascii=False, indent=2))
        return 1 if report.violations else 0

    if report.violations:
        print("BOUNDARY CHECK FAILED:")
        for v in report.violations:
            print(f"  - {v}")
        return 1

    print(
        f"BOUNDARY CHECK PASSED: scanned {report.scanned_files} architecture files "
        f"(0 leakage, 0 bare paths, 0 core business terms, 0 backflow imports)."
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
