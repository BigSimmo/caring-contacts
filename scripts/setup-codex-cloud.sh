#!/usr/bin/env bash

set -Eeuo pipefail

log() {
  printf '[caring-contacts:codex-cloud:setup] %s\n' "$*"
}

fail() {
  printf '[caring-contacts:codex-cloud:setup] ERROR: %s\n' "$*" >&2
  exit 1
}

repo_root="$(git rev-parse --show-toplevel 2>/dev/null)" || fail "Run this script from the Caring-contacts repository."
cd "$repo_root"
repo_root="$(pwd -P)"

expected_node_major="$(tr -cd '0-9' < .nvmrc)"
[[ -n "$expected_node_major" ]] || fail "Could not read Node major version from .nvmrc."

unset npm_config_http_proxy npm_config_https_proxy npm_config_proxy

node_supported() {
  local version="$1"
  local actual_major actual_minor actual_patch
  [[ "$version" =~ ^([0-9]+)\.([0-9]+)\.([0-9]+)$ ]] || return 1
  actual_major="${BASH_REMATCH[1]}"
  actual_minor="${BASH_REMATCH[2]}"
  actual_patch="${BASH_REMATCH[3]}"
  (( actual_major == expected_node_major )) || return 1
  (( actual_minor > 15 )) && return 0
  (( actual_minor == 15 )) || return 1
  (( actual_patch >= 0 ))
}

select_node24() {
  local current=""
  if command -v node >/dev/null 2>&1; then
    current="$(node -p 'process.versions.node' 2>/dev/null || true)"
    node_supported "$current" && return 0
  fi

  if [[ -d "/opt/node24/bin" ]]; then
    export PATH="/opt/node24/bin:$PATH"
    hash -r
    current="$(node -p 'process.versions.node' 2>/dev/null || true)"
    node_supported "$current" && return 0
  fi

  export NVM_DIR="${NVM_DIR:-$HOME/.nvm}"
  if [[ -s "$NVM_DIR/nvm.sh" ]]; then
    # shellcheck source=/dev/null
    . "$NVM_DIR/nvm.sh"
    nvm use "$expected_node_major" >/dev/null 2>&1 || nvm install "$expected_node_major"
    nvm alias default "$expected_node_major" >/dev/null 2>&1 || true
    hash -r
    current="$(node -p 'process.versions.node' 2>/dev/null || true)"
    node_supported "$current" && return 0
  fi

  fail "Node >=24.15.0 <25 is required (found ${current:-none}); configure Node ${expected_node_major} in the Cloud environment."
}

select_node24

npm_major="$(npm --version 2>/dev/null | cut -d. -f1 || true)"
if [[ "$npm_major" != "11" ]]; then
  log "Installing npm@11 (detected ${npm_major:-none})."
  npm install --global npm@11 --no-audit --no-fund
  hash -r
fi

node_bin_dir="$(dirname "$(command -v node)")"
profile_begin="# BEGIN:caring-contacts-codex-cloud"
profile_end="# END:caring-contacts-codex-cloud"
for shell_profile in "$HOME/.bashrc" "$HOME/.profile" "$HOME/.bash_profile"; do
  touch "$shell_profile"
  if ! grep -Fq "$profile_begin" "$shell_profile"; then
    printf '\n%s\nexport PATH="%s:$PATH"\n%s\n' "$profile_begin" "$node_bin_dir" "$profile_end" >> "$shell_profile"
  fi
done

log "Installing locked dependencies (PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=${PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD:-1})."
PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD="${PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD:-1}" \
  npm ci --include=dev --prefer-offline --no-audit --no-fund

if [[ "${CODEX_CLOUD_INSTALL_PLAYWRIGHT:-0}" = "1" ]]; then
  npx playwright install chromium
fi

log "Caring Contacts Codex Cloud setup complete (Node $(node -v), npm $(npm -v))."
