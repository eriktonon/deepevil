#!/usr/bin/env bash
set -euo pipefail
umask 022

# ============================================================================
# DeepEvil v2.0 — Reproducible Hardened Linux .AppImage Builder (AD-8 / STORY-05)
# ============================================================================
# Guarantees:
#   - Bundles Tauri v2 desktop binary + read-only Node core + SHA-256 verified Node 22 runtime
#   - Preserves APPIMAGE_ORIG_LD_LIBRARY_PATH via AppRun so host llama-server/CUDA works cleanly
#   - Enforces hard CI gates: <= 80 MiB (83886080 bytes), zero .gguf/.env/.sqlite/better-sqlite3,
#     zero hardcoded private LAN IPs or secrets
#   - Generates and verifies <artifact>.AppImage.sha256

readonly SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
readonly REPO_ROOT="$(cd -- "${SCRIPT_DIR}/../.." && pwd)"
readonly APP_VERSION="2.0.0"
readonly MAX_APPIMAGE_BYTES=83886080 # 80 MiB hard ceiling (AD-8 / STORY-05 AC-2)

# Pinned official Node.js v22 LTS runtime (with node:sqlite FTS5 enabled) verified against nodejs.org SHASUMS256.txt
readonly NODE_VERSION="22.23.5"
readonly NODE_TARBALL="node-v${NODE_VERSION}-linux-x64.tar.xz"
readonly NODE_DIST_URL="https://nodejs.org/dist/v${NODE_VERSION}"
readonly NODE_TARBALL_SHA256="cdeb8670a0c81f51b4dc4ac61919f9b1ad917b304bf8221eb939570663d240f8"

VERIFY_ONLY=0
SKIP_CARGO_BUILD=0
OUTPUT_PATH="${REPO_ROOT}/dist/DeepEvil-${APP_VERSION}-x86_64.AppImage"
LOCAL_NODE_TARBALL=""
APPIMAGETOOL_BIN="${APPIMAGETOOL:-}"

usage() {
  cat <<EOF
Usage: $(basename "$0") [options]

Options:
  --verify-only, --dry-run   Validate scripts, assets, AppDir layout, secrets/LAN-IP hygiene
                             and budget without requiring appimagetool or downloading Node.js
  --output <path>            Destination .AppImage path (default: dist/DeepEvil-${APP_VERSION}-x86_64.AppImage)
  --skip-cargo-build         Reuse pre-built src-tauri/target/release/deepevil-desktop
  --node-tarball <path>      Use a local ${NODE_TARBALL} archive (still SHA-256 verified)
  --appimagetool <path>      Explicit path to appimagetool binary
  -h, --help                 Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --verify-only|--dry-run)
      VERIFY_ONLY=1
      shift
      ;;
    --skip-cargo-build)
      SKIP_CARGO_BUILD=1
      shift
      ;;
    --output)
      OUTPUT_PATH="$2"
      shift 2
      ;;
    --node-tarball)
      LOCAL_NODE_TARBALL="$2"
      shift 2
      ;;
    --appimagetool)
      APPIMAGETOOL_BIN="$2"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "ERROR: Unknown option: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/deepevil-appimage.XXXXXX")"
trap 'rm -rf "${WORK_DIR}"' EXIT

APPDIR="${WORK_DIR}/DeepEvil.AppDir"

log() {
  printf '[build-appimage] %s\n' "$*"
}

fail() {
  printf '[build-appimage] ERROR: %s\n' "$*" >&2
  exit 1
}

require_file() {
  local path="$1"
  [[ -f "${path}" ]] || fail "Required file missing: ${path}"
}

verify_static_prerequisites() {
  log "Checking static prerequisites & supply-chain invariants..."
  require_file "${SCRIPT_DIR}/AppRun"
  require_file "${REPO_ROOT}/packaging/arch/deepevil-desktop.desktop"
  require_file "${REPO_ROOT}/package.json"
  require_file "${REPO_ROOT}/package-lock.json"
  require_file "${REPO_ROOT}/bin/deepevil-server.js"
  require_file "${REPO_ROOT}/catalog/models.json"
  require_file "${REPO_ROOT}/catalog/runtimes.json"
  require_file "${REPO_ROOT}/public/vendor/htmx.min.js"
  require_file "${REPO_ROOT}/public/i18n.js"
  require_file "${REPO_ROOT}/public/desktop-bridge.js"
  require_file "${REPO_ROOT}/public/favicon.svg"
  require_file "${REPO_ROOT}/src-tauri/icons/32x32.png"
  require_file "${REPO_ROOT}/src-tauri/icons/128x128.png"
  require_file "${REPO_ROOT}/src-tauri/icons/128x128@2x.png"
  require_file "${REPO_ROOT}/src-tauri/icons/icon.png"

  # Validate AppRun syntax & mandatory APPIMAGE_ORIG_LD_LIBRARY_PATH preservation
  sh -n "${SCRIPT_DIR}/AppRun" || fail "AppRun shell syntax error"
  grep -q 'APPIMAGE_ORIG_LD_LIBRARY_PATH="\${LD_LIBRARY_PATH:-}"' "${SCRIPT_DIR}/AppRun" \
    || fail "AppRun must preserve APPIMAGE_ORIG_LD_LIBRARY_PATH before modifying LD_LIBRARY_PATH"

  # Verify Node tarball SHA-256 constant format (64 lowercase hex chars)
  [[ "${NODE_TARBALL_SHA256}" =~ ^[a-f0-9]{64}$ ]] \
    || fail "NODE_TARBALL_SHA256 must be a valid 64-char hex digest"

  # Ensure zero better-sqlite3 native dependency in package.json
  if grep -q '"better-sqlite3"' "${REPO_ROOT}/package.json"; then
    fail "Forbidden native addon better-sqlite3 found in package.json"
  fi
}

stage_core_appdir() {
  log "Staging read-only AppDir layout at ${APPDIR}..."
  local core_dir="${APPDIR}/usr/lib/deepevil"

  install -dm755 \
    "${APPDIR}/usr/bin" \
    "${core_dir}/bin" \
    "${core_dir}/public/vendor" \
    "${APPDIR}/usr/share/applications" \
    "${APPDIR}/usr/share/icons/hicolor/scalable/apps" \
    "${APPDIR}/usr/share/icons/hicolor/32x32/apps" \
    "${APPDIR}/usr/share/icons/hicolor/128x128/apps" \
    "${APPDIR}/usr/share/icons/hicolor/256x256/apps" \
    "${APPDIR}/usr/share/icons/hicolor/512x512/apps"

  # AppRun & desktop metadata (AppImage Type 2 spec)
  install -Dm755 "${SCRIPT_DIR}/AppRun" "${APPDIR}/AppRun"
  install -Dm644 "${REPO_ROOT}/packaging/arch/deepevil-desktop.desktop" "${APPDIR}/deepevil-desktop.desktop"
  install -Dm644 "${REPO_ROOT}/packaging/arch/deepevil-desktop.desktop" "${APPDIR}/usr/share/applications/deepevil-desktop.desktop"

  # Icons (root AppDir icon + .DirIcon + hicolor theme)
  install -Dm644 "${REPO_ROOT}/src-tauri/icons/icon.png" "${APPDIR}/deepevil-desktop.png"
  ln -sf "deepevil-desktop.png" "${APPDIR}/.DirIcon"
  install -Dm644 "${REPO_ROOT}/public/favicon.svg" "${APPDIR}/usr/share/icons/hicolor/scalable/apps/deepevil-desktop.svg"
  install -Dm644 "${REPO_ROOT}/src-tauri/icons/32x32.png" "${APPDIR}/usr/share/icons/hicolor/32x32/apps/deepevil-desktop.png"
  install -Dm644 "${REPO_ROOT}/src-tauri/icons/128x128.png" "${APPDIR}/usr/share/icons/hicolor/128x128/apps/deepevil-desktop.png"
  install -Dm644 "${REPO_ROOT}/src-tauri/icons/128x128@2x.png" "${APPDIR}/usr/share/icons/hicolor/256x256/apps/deepevil-desktop.png"
  install -Dm644 "${REPO_ROOT}/src-tauri/icons/icon.png" "${APPDIR}/usr/share/icons/hicolor/512x512/apps/deepevil-desktop.png"

  # Explicit read-only DeepEvil Core allowlist (zero .env, data/, tests/, screenshots/, .pe-agents-ibm/, .git)
  install -Dm644 "${REPO_ROOT}/package.json" "${core_dir}/package.json"
  install -Dm644 "${REPO_ROOT}/package-lock.json" "${core_dir}/package-lock.json"
  install -Dm644 "${REPO_ROOT}/.env.example" "${core_dir}/.env.example"
  install -Dm644 "${REPO_ROOT}/LICENSE" "${core_dir}/LICENSE"
  install -Dm755 "${REPO_ROOT}/bin/deepevil-server.js" "${core_dir}/bin/deepevil-server.js"

  cp -a "${REPO_ROOT}/catalog" "${core_dir}/catalog"
  cp -a "${REPO_ROOT}/src" "${core_dir}/src"
  install -Dm644 "${REPO_ROOT}/public/i18n.js" "${core_dir}/public/i18n.js"
  install -Dm644 "${REPO_ROOT}/public/app.js" "${core_dir}/public/app.js"
  install -Dm644 "${REPO_ROOT}/public/desktop-bridge.js" "${core_dir}/public/desktop-bridge.js"
  install -Dm644 "${REPO_ROOT}/public/styles.css" "${core_dir}/public/styles.css"
  install -Dm644 "${REPO_ROOT}/public/favicon.svg" "${core_dir}/public/favicon.svg"
  cp -a "${REPO_ROOT}/public/vendor/." "${core_dir}/public/vendor/"

  if [[ "${VERIFY_ONLY}" -eq 1 ]]; then
    if [[ -d "${REPO_ROOT}/node_modules" ]]; then
      cp -a "${REPO_ROOT}/node_modules" "${core_dir}/node_modules"
    fi
    if [[ -f "${REPO_ROOT}/src-tauri/target/release/deepevil-desktop" ]]; then
      install -Dm755 "${REPO_ROOT}/src-tauri/target/release/deepevil-desktop" "${APPDIR}/usr/bin/deepevil-desktop"
    fi
  else
    log "Installing clean production node_modules inside staging AppDir..."
    (cd "${core_dir}" && npm ci --omit=dev --ignore-scripts)
  fi

  # Normalize read-only permissions inside core tree
  find "${core_dir}" -type d -exec chmod 0755 {} +
  find "${core_dir}" -type f -exec chmod 0644 {} +
  chmod 0755 "${core_dir}/bin/deepevil-server.js"
}

bundle_tauri_and_node_runtime() {
  local desktop_bin="${REPO_ROOT}/src-tauri/target/release/deepevil-desktop"
  if [[ "${SKIP_CARGO_BUILD}" -eq 0 ]]; then
    log "Building Tauri v2 release binary (cargo build --release --locked)..."
    (cd "${REPO_ROOT}/src-tauri" && cargo build --release --locked)
  fi
  require_file "${desktop_bin}"
  install -Dm755 "${desktop_bin}" "${APPDIR}/usr/bin/deepevil-desktop"

  local tarball_path="${WORK_DIR}/${NODE_TARBALL}"
  if [[ -n "${LOCAL_NODE_TARBALL}" ]]; then
    require_file "${LOCAL_NODE_TARBALL}"
    cp "${LOCAL_NODE_TARBALL}" "${tarball_path}"
  else
    log "Fetching official Node.js v${NODE_VERSION} SHASUMS256.txt & verifying pinned digest..."
    local shasums_file="${WORK_DIR}/SHASUMS256.txt"
    curl -fsSL --proto '=https' --tlsv1.2 "${NODE_DIST_URL}/SHASUMS256.txt" -o "${shasums_file}"
    local upstream_sha
    upstream_sha="$(awk -v f="${NODE_TARBALL}" '$2 == f { print $1 }' "${shasums_file}")"
    [[ "${upstream_sha}" == "${NODE_TARBALL_SHA256}" ]] \
      || fail "Upstream SHASUMS256.txt mismatch for ${NODE_TARBALL}: got '${upstream_sha}', expected '${NODE_TARBALL_SHA256}'"

    log "Downloading ${NODE_TARBALL}..."
    curl -fsSL --proto '=https' --tlsv1.2 "${NODE_DIST_URL}/${NODE_TARBALL}" -o "${tarball_path}"
  fi

  log "Verifying SHA-256 digest of ${NODE_TARBALL}..."
  printf '%s  %s\n' "${NODE_TARBALL_SHA256}" "${tarball_path}" | sha256sum -c - \
    || fail "SHA-256 verification FAILED for ${NODE_TARBALL}"

  log "Extracting regular executable node binary into AppDir/usr/bin/node..."
  local node_extract="${WORK_DIR}/node-extract"
  mkdir -p "${node_extract}"
  tar -xJf "${tarball_path}" -C "${node_extract}" "node-v${NODE_VERSION}-linux-x64/bin/node"
  local extracted_node="${node_extract}/node-v${NODE_VERSION}-linux-x64/bin/node"
  [[ -f "${extracted_node}" && ! -L "${extracted_node}" ]] \
    || fail "Extracted Node binary is missing or is a symlink"
  install -Dm755 "${extracted_node}" "${APPDIR}/usr/bin/node"
}

audit_appdir() {
  log "Running mandatory AppDir hygiene, secret & LAN-IP gates..."

  # 1. Forbidden files / directories
  local forbidden
  forbidden="$(find "${APPDIR}" \( \
      -name '.env' -o -name '.env.local' -o -name '.env.production' \
      -o -name '*.gguf' -o -name '*.sqlite' -o -name '*.sqlite-wal' -o -name '*.sqlite-shm' \
      -o -name 'better-sqlite3' \
    \) -print)"
  if [[ -n "${forbidden}" ]]; then
    printf '%s\n' "${forbidden}" >&2
    fail "Forbidden files detected inside AppDir"
  fi

  # 2. Zero concrete private LAN IP addresses in first-party runtime code/config/metadata
  #    (allows only RFC 1918 CIDR documentation 192.168.0.0/16; excludes third-party npm README examples)
  local lan_leaks
  lan_leaks="$(grep -rInE '192\.168\.[0-9]+\.[0-9]+' \
    "${APPDIR}/usr/lib/deepevil/bin" \
    "${APPDIR}/usr/lib/deepevil/src" \
    "${APPDIR}/usr/lib/deepevil/public" \
    "${APPDIR}/usr/lib/deepevil/catalog" \
    "${APPDIR}/usr/lib/deepevil/package.json" \
    "${APPDIR}/usr/lib/deepevil/.env.example" \
    "${APPDIR}/AppRun" \
    "${APPDIR}/deepevil-desktop.desktop" 2>/dev/null \
    | grep -v '192\.168\.0\.0/16' || true)"
  if [[ -n "${lan_leaks}" ]]; then
    printf '%s\n' "${lan_leaks}" >&2
    fail "Hardcoded private LAN IP detected inside AppDir"
  fi

  # 3. Zero secrets / private keys across first-party files and non-markdown runtime code
  local secret_leaks
  secret_leaks="$(grep -rInE --exclude='*.md' \
    '(sk-ant-[A-Za-z0-9_-]{10,}|sk-proj-[A-Za-z0-9_-]{10,}|ghp_[A-Za-z0-9]{20,}|glpat-[A-Za-z0-9_-]{15,}|-----BEGIN [A-Z ]*PRIVATE KEY-----)' \
    "${APPDIR}/usr/lib/deepevil" "${APPDIR}/AppRun" "${APPDIR}/deepevil-desktop.desktop" 2>/dev/null || true)"
  if [[ -n "${secret_leaks}" ]]; then
    printf '%s\n' "${secret_leaks}" >&2
    fail "Potential secret or private key detected inside AppDir"
  fi

  # 4. Zero legacy 'Perplexity Local' branding in packaged metadata
  if grep -rIn 'Perplexity Local' "${APPDIR}/deepevil-desktop.desktop" "${APPDIR}/AppRun" 2>/dev/null; then
    fail "Legacy 'Perplexity Local' branding detected in AppImage metadata"
  fi

  local staged_bytes
  staged_bytes="$(du -sb "${APPDIR}/usr/lib/deepevil" | awk '{print $1}')"
  log "Staged core tree size (uncompressed): ${staged_bytes} bytes"
}

resolve_appimagetool() {
  if [[ -n "${APPIMAGETOOL_BIN}" ]]; then
    [[ -x "${APPIMAGETOOL_BIN}" ]] || fail "Specified --appimagetool is not executable: ${APPIMAGETOOL_BIN}"
    echo "${APPIMAGETOOL_BIN}"
    return 0
  fi
  if command -v appimagetool >/dev/null 2>&1; then
    command -v appimagetool
    return 0
  fi
  fail "appimagetool not found in PATH. Install appimagetool or pass --appimagetool <path>, or use --verify-only."
}

build_and_verify_appimage() {
  local tool
  tool="$(resolve_appimagetool)"

  mkdir -p "$(dirname -- "${OUTPUT_PATH}")"
  rm -f "${OUTPUT_PATH}" "${OUTPUT_PATH}.sha256"

  log "Packaging SquashFS AppImage via ${tool} (zstd compression)..."
  ARCH=x86_64 APPIMAGE_EXTRACT_AND_RUN=1 "${tool}" --comp zstd "${APPDIR}" "${OUTPUT_PATH}"
  chmod 0755 "${OUTPUT_PATH}"

  local final_bytes
  final_bytes="$(stat -c '%s' "${OUTPUT_PATH}")"
  local final_mib
  final_mib="$(awk -v b="${final_bytes}" 'BEGIN { printf "%.2f", b / 1048576 }')"
  log "Artifact size: ${final_bytes} bytes (${final_mib} MiB / limit 80.00 MiB)"

  if (( final_bytes > MAX_APPIMAGE_BYTES )); then
    rm -f "${OUTPUT_PATH}"
    fail "AppImage size ${final_bytes} bytes exceeds 80 MiB ceiling (${MAX_APPIMAGE_BYTES} bytes)"
  fi

  local out_dir out_base
  out_dir="$(cd -- "$(dirname -- "${OUTPUT_PATH}")" && pwd)"
  out_base="$(basename -- "${OUTPUT_PATH}")"
  (
    cd "${out_dir}"
    sha256sum "${out_base}" > "${out_base}.sha256"
    sha256sum -c "${out_base}.sha256"
  )
  log "[APPIMAGE_BUILD: PASS | ${out_base} | ${final_mib} MiB | sha256 verified]"
}

main() {
  verify_static_prerequisites
  stage_core_appdir
  if [[ "${VERIFY_ONLY}" -eq 1 ]]; then
    audit_appdir
    log "[APPIMAGE_VERIFY: PASS | mode=verify-only | node=${NODE_VERSION} | budget<=80MiB]"
    return 0
  fi

  bundle_tauri_and_node_runtime
  audit_appdir
  build_and_verify_appimage
}

main "$@"
