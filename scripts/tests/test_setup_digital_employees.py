#!/usr/bin/env python3
"""Unit tests for scripts/setup-digital-employees.sh."""

from __future__ import annotations

import shutil
import stat
import subprocess
import tempfile
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
SETUP_SCRIPT = REPO_ROOT / "scripts" / "setup-digital-employees.sh"


def _write_stub(bin_dir: Path, name: str, body: str) -> None:
    p = bin_dir / name
    p.write_text(f"#!/usr/bin/env sh\n{body}\n", encoding="utf-8")
    p.chmod(p.stat().st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)


def _populate_isolated_posix_bins(bin_dir: Path) -> None:
    """Expose only basic POSIX utilities without leaking host /usr/bin/tmux or tern."""
    for cmd in (
        "bash",
        "sh",
        "uname",
        "dirname",
        "basename",
        "head",
        "cat",
        "mkdir",
        "rm",
        "cp",
        "chmod",
        "find",
        "tar",
        "mktemp",
        "env",
        "tr",
        "sed",
    ):
        resolved = shutil.which(cmd)
        if resolved and not (bin_dir / cmd).exists():
            (bin_dir / cmd).symlink_to(Path(resolved))


class SetupDigitalEmployeesScriptTest(unittest.TestCase):
    def test_bash_syntax_is_valid(self) -> None:
        proc = subprocess.run(["bash", "-n", str(SETUP_SCRIPT)], capture_output=True, text=True)
        self.assertEqual(proc.returncode, 0, proc.stderr)

    def test_help_flag_prints_usage_and_exits_zero(self) -> None:
        proc = subprocess.run([str(SETUP_SCRIPT), "--help"], capture_output=True, text=True)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertIn("--check-only", proc.stdout)
        self.assertIn("--dry-run", proc.stdout)
        self.assertIn("--no-amg", proc.stdout)
        self.assertIn("AMG_MIRROR_URL", proc.stdout)

    def test_unknown_flag_exits_two(self) -> None:
        proc = subprocess.run([str(SETUP_SCRIPT), "--does-not-exist"], capture_output=True, text=True)
        self.assertEqual(proc.returncode, 2)

    def test_check_only_succeeds_with_bun_wt_tmux_no_amg(self) -> None:
        bun_path = shutil.which("bun")
        self.assertIsNotNone(bun_path, "bun must be installed on test host")
        with tempfile.TemporaryDirectory() as tmp:
            bin_dir = Path(tmp) / "bin"
            bin_dir.mkdir()
            _populate_isolated_posix_bins(bin_dir)
            (bin_dir / "bun").symlink_to(Path(bun_path))
            _write_stub(bin_dir, "wt", 'echo "wt 0.81.0"')
            _write_stub(bin_dir, "tmux", 'echo "tmux 3.4"')
            env = {
                "PATH": str(bin_dir),
                "HOME": tmp,
            }
            proc = subprocess.run(
                ["bash", str(SETUP_SCRIPT), "--check-only", "--no-amg"],
                capture_output=True,
                text=True,
                env=env,
            )
            self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
            self.assertIn("[OK]   tmux (tmux 3.4)", proc.stdout)
            self.assertIn("assign-skills parity check passed", proc.stdout)

    def test_check_only_fails_when_neither_tmux_nor_tern_installed(self) -> None:
        bun_path = shutil.which("bun")
        self.assertIsNotNone(bun_path)
        with tempfile.TemporaryDirectory() as tmp:
            bin_dir = Path(tmp) / "bin"
            bin_dir.mkdir()
            _populate_isolated_posix_bins(bin_dir)
            (bin_dir / "bun").symlink_to(Path(bun_path))
            _write_stub(bin_dir, "wt", 'echo "wt 0.81.0"')
            env = {
                "PATH": str(bin_dir),
                "HOME": tmp,
            }
            proc = subprocess.run(
                ["bash", str(SETUP_SCRIPT), "--check-only", "--no-amg"],
                capture_output=True,
                text=True,
                env=env,
            )
            self.assertEqual(proc.returncode, 1, proc.stdout + proc.stderr)
            self.assertIn("[MISS] tmux", proc.stdout)

    def test_dry_run_honors_amg_mirror_url_override(self) -> None:
        bun_path = shutil.which("bun")
        self.assertIsNotNone(bun_path)
        with tempfile.TemporaryDirectory() as tmp:
            bin_dir = Path(tmp) / "bin"
            bin_dir.mkdir()
            _populate_isolated_posix_bins(bin_dir)
            (bin_dir / "bun").symlink_to(Path(bun_path))
            _write_stub(bin_dir, "wt", 'echo "wt 0.81.0"')
            _write_stub(bin_dir, "tmux", 'echo "tmux 3.4"')
            env = {
                "PATH": str(bin_dir),
                "HOME": tmp,
                "AMG_MIRROR_URL": "https://mirror.internal.example/amg-releases",
            }
            proc = subprocess.run(
                ["bash", str(SETUP_SCRIPT), "--dry-run"],
                capture_output=True,
                text=True,
                env=env,
            )
            self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
            self.assertIn("https://mirror.internal.example/amg-releases/amg_", proc.stdout)
            self.assertIn("[DRY]", proc.stdout)


if __name__ == "__main__":
    unittest.main()
