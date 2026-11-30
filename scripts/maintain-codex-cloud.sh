#!/usr/bin/env bash

set -Eeuo pipefail

log() {
  printf '[caring-contacts:codex-cloud:maintenance] %s\n' "$*"
}

fail() {
  printf '[caring-contacts:codex-cloud:maintenance] ERROR: %s\n' "$*" >&2
  exit 1
}

repo_root="$(git rev-parse --show-toplevel 2>/dev/null)" || fail "Run this script from the Caring-contacts repository."
cd "$repo_root"
repo_root="$(pwd -P)"

unset npm_config_http_proxy npm_config_https_proxy npm_config_proxy

export NVM_DIR="${NVM_DIR:-$HOME/.nvm}"
if [[ -s "$NVM_DIR/nvm.sh" ]]; then
  # shellcheck source=/dev/null
  . "$NVM_DIR/nvm.sh"
  nvm use "$(tr -cd '0-9' < .nvmrc)" >/dev/null 2>&1 || true
elif [[ -d "/opt/node24/bin" ]]; then
  export PATH="/opt/node24/bin:$PATH"
fi
hash -r

if ! command -v node >/dev/null 2>&1 || [[ "$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || true)" != "24" ]]; then
  log "Node 24 not active; running full setup."
  exec bash scripts/setup-codex-cloud.sh
fi

if [[ "$(npm --version 2>/dev/null | cut -d. -f1 || true)" != "11" ]]; then
  log "npm 11 not active; running full setup."
  exec bash scripts/setup-codex-cloud.sh
fi

if [[ ! -d node_modules ]]; then
  log "node_modules missing; installing locked dependencies."
  PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD="${PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD:-1}" \
    npm ci --include=dev --prefer-offline --no-audit --no-fund
fi

log "Caring Contacts Codex Cloud maintenance complete."
