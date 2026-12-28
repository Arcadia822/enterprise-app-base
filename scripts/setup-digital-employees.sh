#!/usr/bin/env bash
# One-click idempotent bootstrapper for Enterprise App Base Digital Employees.
# Compatible with macOS and Linux (bash 3.2+ / zsh invocation via bash).
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"

CHECK_ONLY=0
DRY_RUN=0
NO_AMG=0
REQUIRE_TMUX=0

# Security invariant: NEVER default AMG_REPO to an unowned namespace.
# Callers installing AMG MUST supply an explicit trusted AMG_REPO or AMG_MIRROR_URL
# AND pin AMG_SHA256 (64-hex SHA-256 checksum of the archive) before extraction.
AMG_REPO="${AMG_REPO:-}"
AMG_MIRROR_URL="${AMG_MIRROR_URL:-}"
AMG_VERSION="${AMG_VERSION:-latest}"
AMG_SHA256="${AMG_SHA256:-}"

MISSING_REQUIRED=()
WARNINGS=()
_CLEANUP_TMPDIR=""

cleanup_tmpdir() {
  if [[ -n "${_CLEANUP_TMPDIR:-}" ]]; then
    rm -rf -- "$_CLEANUP_TMPDIR"
    _CLEANUP_TMPDIR=""
  fi
}
trap cleanup_tmpdir EXIT

usage() {
  cat <<'EOF'
Usage: scripts/setup-digital-employees.sh [OPTIONS]

Idempotently checks or installs prerequisites for Enterprise App Base Digital Employees
(bun, wt/Worktrunk, tmux/tern, optional amg + agy-amg plugin) and verifies the
vendored project-local Factory skill (.agents/skills/factory).

Options:
  --check-only     Read-only prerequisite & parity check (no installs or writes)
  --dry-run        Print install actions without executing mutations
  --no-amg         Lightweight mode (Path A): skip AMG & agy-amg plugin checks/installs
  --require-tmux   Require tmux binary even if tern is already installed
  -h, --help       Show this help message

Environment overrides (required when installing amg without --no-amg):
  AMG_REPO         Trusted GitHub owner/repo for AMG releases (no default; must be set unless AMG_MIRROR_URL is set)
  AMG_MIRROR_URL   Custom base URL for AMG release tarballs (overrides GitHub Releases)
  AMG_VERSION      Release tag or "latest" (default: latest)
  AMG_SHA256       Required 64-hex SHA-256 digest of the downloaded amg tarball (verified fail-closed before extraction)
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --check-only)
      CHECK_ONLY=1
      shift
      ;;
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    --no-amg)
      NO_AMG=1
      shift
      ;;
    --require-tmux)
      REQUIRE_TMUX=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      printf 'ERROR: unknown option: %s\n' "$1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

log_info() { printf '[setup] %s\n' "$*"; }
log_ok()   { printf '  [OK]   %s\n' "$*"; }
log_warn() { printf '  [WARN] %s\n' "$*"; WARNINGS+=("$*"); }
log_miss() { printf '  [MISS] %s\n' "$*"; MISSING_REQUIRED+=("$*"); }

run_cmd() {
  if [[ "$DRY_RUN" -eq 1 ]]; then
    printf '  [DRY]  %s\n' "$*"
    return 0
  fi
  "$@"
}

detect_os() {
  local uname_s
  uname_s="$(uname -s)"
  case "$uname_s" in
    Darwin) printf 'darwin' ;;
    Linux)  printf 'linux' ;;
    *)      printf 'unknown' ;;
  esac
}

detect_arch() {
  local uname_m
  uname_m="$(uname -m)"
  case "$uname_m" in
    arm64|aarch64) printf 'arm64' ;;
    x86_64|amd64)  printf 'amd64' ;;
    *)             printf '%s' "$uname_m" ;;
  esac
}

OS="$(detect_os)"
ARCH="$(detect_arch)"

have_cmd() {
  command -v "$1" >/dev/null 2>&1
}

compute_sha256() {
  local file_path="$1"
  if have_cmd sha256sum; then
    sha256sum "$file_path" | awk '{print tolower($1)}'
    return 0
  fi
  if have_cmd shasum; then
    shasum -a 256 "$file_path" | awk '{print tolower($1)}'
    return 0
  fi
  if have_cmd openssl; then
    openssl dgst -sha256 "$file_path" | awk '{print tolower($NF)}'
    return 0
  fi
  return 1
}

is_valid_sha256() {
  local value="$1"
  [[ "$value" =~ ^[0-9a-fA-F]{64}$ ]]
}

ensure_bun() {
  if have_cmd bun; then
    log_ok "bun ($(bun --version 2>/dev/null || printf 'installed'))"
    return 0
  fi
  if [[ "$CHECK_ONLY" -eq 1 ]]; then
    log_miss "bun (install: curl -fsSL https://bun.sh/install | bash)"
    return 0
  fi
  if [[ "$OS" == "darwin" ]] && have_cmd brew; then
    log_info "Installing bun via Homebrew..."
    run_cmd brew install oven-sh/bun/bun
  elif have_cmd curl; then
    log_info "Installing bun via official installer..."
    if [[ "$DRY_RUN" -eq 1 ]]; then
      printf '  [DRY]  curl -fsSL https://bun.sh/install | bash\n'
    else
      curl -fsSL https://bun.sh/install | bash
      export PATH="${HOME}/.bun/bin:${PATH}"
    fi
  else
    log_miss "bun (curl or brew required for automatic installation)"
    return 0
  fi
  if [[ "$DRY_RUN" -eq 0 ]] && ! have_cmd bun; then
    log_miss "bun installed but not found on PATH; add \$HOME/.bun/bin to PATH"
  fi
}

ensure_wt() {
  if have_cmd wt; then
    log_ok "wt ($(wt --version 2>/dev/null | head -n 1 || printf 'installed'))"
    return 0
  fi
  if [[ "$CHECK_ONLY" -eq 1 ]]; then
    log_miss "wt / Worktrunk (macOS: brew install max-sixty/tap/worktrunk; Linux: cargo install worktrunk)"
    return 0
  fi
  if [[ "$OS" == "darwin" ]] && have_cmd brew; then
    log_info "Installing Worktrunk (wt) via Homebrew..."
    run_cmd brew install max-sixty/tap/worktrunk
  elif have_cmd cargo; then
    log_info "Installing Worktrunk (wt) via cargo..."
    run_cmd cargo install worktrunk
  else
    log_miss "wt / Worktrunk (install via brew install max-sixty/tap/worktrunk or cargo install worktrunk)"
    return 0
  fi
  if [[ "$DRY_RUN" -eq 0 ]] && ! have_cmd wt; then
    log_miss "wt installed but not found on PATH"
  fi
}

ensure_terminal_runtime() {
  local has_tmux=0
  local has_tern=0
  if have_cmd tmux; then has_tmux=1; fi
  if have_cmd tern; then has_tern=1; fi

  if [[ "$has_tmux" -eq 1 ]]; then
    log_ok "tmux ($(tmux -V 2>/dev/null || printf 'installed'))"
  fi
  if [[ "$has_tern" -eq 1 ]]; then
    log_ok "tern ($(tern --version 2>/dev/null | head -n 1 || printf 'installed'))"
  fi

  if [[ "$has_tmux" -eq 1 ]]; then
    return 0
  fi
  if [[ "$has_tern" -eq 1 && "$REQUIRE_TMUX" -eq 0 ]]; then
    log_warn "tmux not installed (optional while tern is active; install tmux if switching to tmux runtime)"
    return 0
  fi

  if [[ "$CHECK_ONLY" -eq 1 ]]; then
    if [[ "$OS" == "darwin" ]]; then
      log_miss "tmux (install: brew install tmux)"
    else
      log_miss "tmux (install: sudo apt-get install -y tmux  # or dnf/yum/pacman)"
    fi
    return 0
  fi

  if [[ "$OS" == "darwin" ]] && have_cmd brew; then
    log_info "Installing tmux via Homebrew..."
    run_cmd brew install tmux
  elif [[ "$OS" == "linux" ]]; then
    if have_cmd apt-get; then
      log_info "Installing tmux via apt-get..."
      run_cmd sudo apt-get update
      run_cmd sudo apt-get install -y tmux
    elif have_cmd dnf; then
      log_info "Installing tmux via dnf..."
      run_cmd sudo dnf install -y tmux
    elif have_cmd yum; then
      log_info "Installing tmux via yum..."
      run_cmd sudo yum install -y tmux
    elif have_cmd pacman; then
      log_info "Installing tmux via pacman..."
      run_cmd sudo pacman -Sy --noconfirm tmux
    else
      log_miss "tmux (no supported Linux package manager found; please install tmux manually)"
      return 0
    fi
  else
    log_miss "tmux (install tmux manually and re-run)"
    return 0
  fi

  if [[ "$DRY_RUN" -eq 0 ]] && ! have_cmd tmux; then
    log_miss "tmux installation finished but tmux not found on PATH"
  fi
}

amg_plugin_installed() {
  local plugin_dir="${HOME}/.gemini/config/plugins/amg"
  [[ -d "$plugin_dir" ]] && [[ -f "${plugin_dir}/skills/amg/SKILL.md" || -f "${plugin_dir}/plugin.json" ]]
}

ensure_amg() {
  if [[ "$NO_AMG" -eq 1 ]]; then
    log_ok "amg & agy-amg skipped (--no-amg lightweight mode)"
    return 0
  fi

  local has_amg=0
  local has_plugin=0
  if have_cmd amg; then has_amg=1; fi
  if amg_plugin_installed; then has_plugin=1; fi

  if [[ "$has_amg" -eq 1 ]]; then
    log_ok "amg ($(amg --version 2>/dev/null | head -n 1 || printf 'installed'))"
  fi
  if [[ "$has_plugin" -eq 1 ]]; then
    log_ok "agy-amg plugin (~/.gemini/config/plugins/amg)"
  fi

  if [[ "$has_amg" -eq 1 && "$has_plugin" -eq 1 ]]; then
    return 0
  fi

  local asset_name="amg_${OS}_${ARCH}.tar.gz"
  local download_url=""
  if [[ -n "$AMG_MIRROR_URL" ]]; then
    download_url="${AMG_MIRROR_URL%/}/${asset_name}"
  elif [[ -n "$AMG_REPO" ]]; then
    if [[ "$AMG_VERSION" == "latest" ]]; then
      download_url="https://github.com/${AMG_REPO}/releases/latest/download/${asset_name}"
    else
      download_url="https://github.com/${AMG_REPO}/releases/download/${AMG_VERSION}/${asset_name}"
    fi
  fi

  if [[ "$CHECK_ONLY" -eq 1 ]]; then
    if [[ "$has_amg" -eq 0 ]]; then
      if [[ -n "$download_url" ]]; then
        log_miss "amg (set AMG_SHA256=<64-hex> and run setup to install from ${download_url}, or use --no-amg)"
      else
        log_miss "amg (set trusted AMG_REPO or AMG_MIRROR_URL + AMG_SHA256=<64-hex>, or use --no-amg)"
      fi
    fi
    if [[ "$has_plugin" -eq 0 ]]; then
      log_miss "agy-amg plugin (~/.gemini/config/plugins/amg missing; install via 'amg plugin install agy' or use --no-amg)"
    fi
    return 0
  fi

  if [[ "$has_amg" -eq 0 ]]; then
    if [[ -z "$download_url" ]]; then
      log_miss "amg download source not configured: set explicit AMG_REPO=<owner/repo> or AMG_MIRROR_URL=<base-url> and AMG_SHA256=<64-hex> (or pass --no-amg)"
      return 0
    fi
    if ! is_valid_sha256 "$AMG_SHA256"; then
      log_miss "amg integrity pin missing/invalid: set AMG_SHA256=<64-hex sha256 of ${asset_name}> before downloading from ${download_url} (or pass --no-amg)"
      return 0
    fi
    local expected_sha256
    expected_sha256="$(printf '%s' "$AMG_SHA256" | tr '[:upper:]' '[:lower:]')"
    local install_bin="${HOME}/.local/bin"
    log_info "Installing amg from ${download_url} (pinned sha256=${expected_sha256})..."
    if [[ "$DRY_RUN" -eq 1 ]]; then
      printf '  [DRY]  mkdir -p "%s"\n' "$install_bin"
      printf '  [DRY]  curl -fsSL "%s" -o <tmp>/%s && verify sha256==%s && tar -xzf <tmp>/%s -C "%s"\n' "$download_url" "$asset_name" "$expected_sha256" "$asset_name" "$install_bin"
    else
      local tmpdir
      tmpdir="$(mktemp -d)"
      _CLEANUP_TMPDIR="$tmpdir"
      trap cleanup_tmpdir RETURN
      mkdir -p "$install_bin"
      local downloaded=0
      if [[ -z "$AMG_MIRROR_URL" ]] && have_cmd gh; then
        if [[ "$AMG_VERSION" == "latest" ]]; then
          if gh release download --repo "$AMG_REPO" --pattern "$asset_name" --dir "$tmpdir" >/dev/null 2>&1; then
            downloaded=1
          fi
        else
          if gh release download "$AMG_VERSION" --repo "$AMG_REPO" --pattern "$asset_name" --dir "$tmpdir" >/dev/null 2>&1; then
            downloaded=1
          fi
        fi
      fi
      if [[ "$downloaded" -eq 0 ]] && have_cmd curl; then
        if curl -fsSL "$download_url" -o "${tmpdir}/${asset_name}" 2>/dev/null; then
          downloaded=1
        fi
      fi
      if [[ "$downloaded" -eq 1 && -f "${tmpdir}/${asset_name}" ]]; then
        local actual_sha256=""
        if ! actual_sha256="$(compute_sha256 "${tmpdir}/${asset_name}")" || [[ -z "$actual_sha256" ]]; then
          log_miss "amg sha256 verification failed: no sha256sum/shasum/openssl available on PATH"
          return 0
        fi
        if [[ "$actual_sha256" != "$expected_sha256" ]]; then
          log_miss "amg sha256 mismatch for ${asset_name}: expected ${expected_sha256}, got ${actual_sha256} (refusing to extract untrusted archive)"
          return 0
        fi
        tar -xzf "${tmpdir}/${asset_name}" -C "$tmpdir"
        local found_bin
        found_bin="$(find "$tmpdir" -type f -name amg -perm -u+x 2>/dev/null | head -n 1 || true)"
        if [[ -n "$found_bin" ]]; then
          cp "$found_bin" "${install_bin}/amg"
          chmod +x "${install_bin}/amg"
          export PATH="${install_bin}:${PATH}"
          log_ok "amg installed to ${install_bin}/amg (sha256 verified)"
        else
          log_miss "amg archive extracted from ${download_url} did not contain executable 'amg'"
        fi
      else
        log_miss "amg download failed from ${download_url} (authenticate gh CLI, verify AMG_MIRROR_URL, or re-run with --no-amg)"
      fi
    fi
  fi

  if [[ "$has_plugin" -eq 0 ]]; then
    if [[ "$DRY_RUN" -eq 1 ]]; then
      printf '  [DRY]  amg plugin install agy  # installs ~/.gemini/config/plugins/amg\n'
    elif have_cmd amg && amg plugin install agy >/dev/null 2>&1; then
      log_ok "agy-amg plugin installed via amg plugin install agy"
    else
      log_warn "agy-amg plugin not found in ~/.gemini/config/plugins/amg; install plugin via 'amg plugin install agy' or run --no-amg for Path A"
    fi
  fi
}

verify_project_factory() {
  local local_factory="${REPO_ROOT}/.agents/skills/factory"
  if [[ ! -f "${local_factory}/SKILL.md" || ! -f "${local_factory}/scripts/assign-skills.ts" ]]; then
    log_miss "vendored Factory skill missing at .agents/skills/factory"
    return 0
  fi
  log_ok "vendored Factory skill (.agents/skills/factory)"

  if have_cmd bun; then
    if bun "${local_factory}/scripts/assign-skills.ts" --project "$REPO_ROOT" --check >/dev/null 2>&1; then
      log_ok "assign-skills parity check passed (.agents/skills/assign-*)"
    else
      log_miss "assign-skills parity check failed; run: bun .agents/skills/factory/scripts/assign-skills.ts --project . --check"
    fi
  else
    log_warn "skipping assign-skills parity check because bun is not available yet"
  fi

  if [[ -f "${REPO_ROOT}/.factory/local.yaml" ]]; then
    log_ok ".factory/local.yaml present (machine-local overrides active)"
  elif [[ -f "${REPO_ROOT}/.factory/local.yaml.example" ]]; then
    log_warn ".factory/local.yaml not created yet; copy .factory/local.yaml.example -> .factory/local.yaml to customize runtime (tmux/tern) & personal bindings"
  fi
}

main() {
  log_info "Enterprise App Base Digital Employees setup (os=${OS}, arch=${ARCH}, check_only=${CHECK_ONLY}, dry_run=${DRY_RUN}, no_amg=${NO_AMG})"
  ensure_bun
  ensure_wt
  ensure_terminal_runtime
  ensure_amg
  verify_project_factory

  printf '\n'
  if [[ "${#MISSING_REQUIRED[@]}" -gt 0 ]]; then
    printf '[setup] FAILED: %d required prerequisite(s) missing:\n' "${#MISSING_REQUIRED[@]}" >&2
    for item in "${MISSING_REQUIRED[@]}"; do
      printf '  - %s\n' "$item" >&2
    done
    exit 1
  fi

  if [[ "${#WARNINGS[@]}" -gt 0 ]]; then
    printf '[setup] Completed with %d note(s).\n' "${#WARNINGS[@]}"
  else
    printf '[setup] All prerequisites verified.\n'
  fi

  if [[ "$NO_AMG" -eq 1 ]]; then
    printf '[setup] Next (Path A — Lightweight): start building on top of enterprise-app-base with .agents/skills/build-on-app-base/SKILL.md.\n'
  else
    printf '[setup] Next (Path B — Full Factory): copy .factory/local.yaml.example -> .factory/local.yaml, then run /factory-setup (or bun .agents/skills/factory/scripts/factory-cli.ts --project . onboarding inspect --json).\n'
  fi
}

main
