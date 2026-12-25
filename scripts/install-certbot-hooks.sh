#!/usr/bin/env bash
#
# Installs the repository-managed certbot renewal hooks:
#   pre/stop-nginx.sh    stop nginx before standalone renewal
#   deploy/copy-certs.sh copy renewed certs, start nginx, refresh MQTT TLS
#   post/start-nginx.sh  ensure nginx is running after renewal
#
# The obsolete deploy/copy-to-nginx.sh hook (docker-compose v1, redundant with
# copy-certs.sh) is removed. Must run as root; safe to re-run on every deploy.

set -euo pipefail

cd "$(dirname "$0")/.."
REPO="$(pwd)"
HOOKS_ROOT="${CERTBOT_HOOKS_ROOT:-/etc/letsencrypt/renewal-hooks}"

if [ "$(id -u)" != "0" ]; then
  echo "[certbot-hooks] must be run as root" >&2
  exit 1
fi

escape_sed_replacement() {
  printf '%s' "$1" | sed 's/[&|]/\\&/g'
}

REPO_ESCAPED="$(escape_sed_replacement "$REPO")"

install_hook() {
  local source_path="$1"
  local target_dir="$2"
  local target_name="$3"
  local target_path="$HOOKS_ROOT/$target_dir/$target_name"
  local temp_path="${target_path}.tmp.$$"

  mkdir -p "$HOOKS_ROOT/$target_dir"
  sed "s|__CONTECH_REPO_ROOT__|$REPO_ESCAPED|g" "$source_path" > "$temp_path"
  chmod 0755 "$temp_path"
  chown root:root "$temp_path"
  mv -f "$temp_path" "$target_path"
  echo "[certbot-hooks] installed $target_path"
}

install_hook "$REPO/scripts/certbot-hooks/pre/stop-nginx.sh" pre stop-nginx.sh
install_hook "$REPO/scripts/certbot-hooks/deploy/copy-certs.sh" deploy copy-certs.sh
install_hook "$REPO/scripts/certbot-hooks/post/start-nginx.sh" post start-nginx.sh

REDUNDANT_HOOK="$HOOKS_ROOT/deploy/copy-to-nginx.sh"
if [ -e "$REDUNDANT_HOOK" ] || [ -L "$REDUNDANT_HOOK" ]; then
  rm -f "$REDUNDANT_HOOK"
  echo "[certbot-hooks] removed redundant $REDUNDANT_HOOK"
fi

echo "[certbot-hooks] renewal hooks ready under $HOOKS_ROOT"
