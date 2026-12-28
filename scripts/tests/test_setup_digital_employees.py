#!/usr/bin/env python3
"""Unit tests for scripts/setup-digital-employees.sh."""

from __future__ import annotations

import hashlib
import io
import shutil
import stat
import subprocess
import tarfile
import tempfile
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
SETUP_SCRIPT = REPO_ROOT / "scripts" / "setup-digital-employees.sh"
SAMPLE_SHA256 = "a" * 64


def _write_stub(bin_dir: Path, name: str, body: str) -> None:
    p = bin_dir / name
    p.write_text(f"#!/usr/bin/env sh\n{body}\n", encoding="utf-8")
    p.chmod(p.stat().st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)


def _populate_isolated_posix_bins(bin_dir: Path) -> None:
    """Expose only basic POSIX utilities without leaking host /usr/bin/tmux or tern."""
    for cmd in (
        "awk",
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
        "sha256sum",
        "shasum",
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
        self.assertIn("AMG_SHA256", proc.stdout)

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

    def test_amg_install_fails_closed_without_explicit_source_or_sha256_pin(self) -> None:
        bun_path = shutil.which("bun")
        self.assertIsNotNone(bun_path)
        with tempfile.TemporaryDirectory() as tmp:
            bin_dir = Path(tmp) / "bin"
            bin_dir.mkdir()
            _populate_isolated_posix_bins(bin_dir)
            (bin_dir / "bun").symlink_to(Path(bun_path))
            _write_stub(bin_dir, "wt", 'echo "wt 0.81.0"')
            _write_stub(bin_dir, "tmux", 'echo "tmux 3.4"')

            # 1) Missing AMG_REPO and AMG_MIRROR_URL -> fail closed (no unowned default namespace)
            proc_no_src = subprocess.run(
                ["bash", str(SETUP_SCRIPT), "--dry-run"],
                capture_output=True,
                text=True,
                env={"PATH": str(bin_dir), "HOME": tmp},
            )
            self.assertEqual(proc_no_src.returncode, 1, proc_no_src.stdout + proc_no_src.stderr)
            self.assertIn("amg download source not configured", proc_no_src.stdout)

            # 2) Mirror provided without AMG_SHA256 -> fail closed
            proc_no_sha = subprocess.run(
                ["bash", str(SETUP_SCRIPT), "--dry-run"],
                capture_output=True,
                text=True,
                env={
                    "PATH": str(bin_dir),
                    "HOME": tmp,
                    "AMG_MIRROR_URL": "https://mirror.internal.example/amg-releases",
                },
            )
            self.assertEqual(proc_no_sha.returncode, 1, proc_no_sha.stdout + proc_no_sha.stderr)
            self.assertIn("amg integrity pin missing/invalid", proc_no_sha.stdout)

    def test_dry_run_honors_amg_mirror_url_and_sha256_pin(self) -> None:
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
                "AMG_SHA256": SAMPLE_SHA256,
            }
            proc = subprocess.run(
                ["bash", str(SETUP_SCRIPT), "--dry-run"],
                capture_output=True,
                text=True,
                env=env,
            )
            self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
            self.assertIn("https://mirror.internal.example/amg-releases/amg_", proc.stdout)
            self.assertIn(f"verify sha256=={SAMPLE_SHA256}", proc.stdout)
            self.assertIn("[DRY]", proc.stdout)

    def test_real_amg_archive_sha256_mismatch_refuses_extraction_and_match_succeeds(self) -> None:
        bun_path = shutil.which("bun")
        self.assertIsNotNone(bun_path)
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            bin_dir = tmp_path / "bin"
            bin_dir.mkdir()
            _populate_isolated_posix_bins(bin_dir)
            (bin_dir / "bun").symlink_to(Path(bun_path))
            _write_stub(bin_dir, "wt", 'echo "wt 0.81.0"')
            _write_stub(bin_dir, "tmux", 'echo "tmux 3.4"')

            # Build a fake amg tarball in tmp and serve it via stub curl
            tar_path = tmp_path / "amg.tar.gz"
            amg_payload = b"#!/usr/bin/env sh\necho 'amg 0.1.0-test'\n"
            with tarfile.open(tar_path, "w:gz") as tf:
                info = tarfile.TarInfo(name="amg")
                info.size = len(amg_payload)
                info.mode = 0o755
                tf.addfile(info, io.BytesIO(amg_payload))
            real_sha = hashlib.sha256(tar_path.read_bytes()).hexdigest()

            _write_stub(
                bin_dir,
                "curl",
                f'out=""\nwhile [ $# -gt 0 ]; do\n  if [ "$1" = "-o" ]; then out="$2"; shift 2; continue; fi\n  shift\ndone\ncp "{tar_path}" "$out"\n',
            )

            # Wrong sha256 -> refuses extraction and does NOT install ~/.local/bin/amg
            home_bad = tmp_path / "home_bad"
            home_bad.mkdir()
            proc_bad = subprocess.run(
                ["bash", str(SETUP_SCRIPT)],
                capture_output=True,
                text=True,
                env={
                    "PATH": str(bin_dir),
                    "HOME": str(home_bad),
                    "AMG_MIRROR_URL": "https://mirror.internal.example/amg-releases",
                    "AMG_SHA256": "0" * 64,
                },
            )
            self.assertEqual(proc_bad.returncode, 1, proc_bad.stdout + proc_bad.stderr)
            self.assertIn("sha256 mismatch", proc_bad.stdout)
            self.assertFalse((home_bad / ".local" / "bin" / "amg").exists())

            # Matching sha256 -> verifies, extracts, installs ~/.local/bin/amg
            home_ok = tmp_path / "home_ok"
            home_ok.mkdir()
            proc_ok = subprocess.run(
                ["bash", str(SETUP_SCRIPT)],
                capture_output=True,
                text=True,
                env={
                    "PATH": str(bin_dir),
                    "HOME": str(home_ok),
                    "AMG_MIRROR_URL": "https://mirror.internal.example/amg-releases",
                    "AMG_SHA256": real_sha,
                },
            )
            self.assertEqual(proc_ok.returncode, 0, proc_ok.stdout + proc_ok.stderr)
            self.assertIn("sha256 verified", proc_ok.stdout)
            self.assertTrue((home_ok / ".local" / "bin" / "amg").is_file())


if __name__ == "__main__":
    unittest.main()
