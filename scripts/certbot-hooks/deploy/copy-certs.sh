#!/usr/bin/env bash
#
# Certbot deploy hook: copy the renewed API/MQTT lineage into nginx's TLS
# directory, reload nginx, and refresh the mosquitto broker certificates.
# Installed by scripts/install-certbot-hooks.sh (the placeholder below is
# replaced with the repository path at install time).
#
# Certificate files are installed via a private temporary file in the same
# directory and an atomic rename, so private keys are never world-readable and
# nginx never sees a half-written certificate.

set -euo pipefail

umask 077

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [ -n "${CONTECH_REPO_ROOT:-}" ]; then
  ROOT="$CONTECH_REPO_ROOT"
elif [ -f "$SCRIPT_DIR/../../../server.js" ] && [ -d "$SCRIPT_DIR/../../../nginx" ]; then
  ROOT="$(cd "$SCRIPT_DIR/../../.." && pwd)"
else
  ROOT="__CONTECH_REPO_ROOT__"
fi

SSL="$ROOT/nginx/ssl"
LINEAGE="${RENEWED_LINEAGE:-/etc/letsencrypt/live/api-bridge.contech-iot.com}"
LOG="/var/log/cert-deploy.log"

if [ ! -s "$LINEAGE/fullchain.pem" ] || [ ! -s "$LINEAGE/privkey.pem" ]; then
  echo "[cert-deploy] renewed certificate files are missing in $LINEAGE" >&2
  exit 1
fi

mkdir -p "$SSL"

install_atomic() {
  local src="$1"
  local dest="$2"
  local mode="$3"
  local tmp

  tmp="$(mktemp "${dest}.tmp.XXXXXX")"
  if ! install -m "$mode" "$src" "$tmp"; then
    rm -f "$tmp"
    return 1
  fi
  mv -f "$tmp" "$dest"
}

install_atomic "$LINEAGE/fullchain.pem" "$SSL/contech-iot.com.fullchain.pem" 0644
install_atomic "$LINEAGE/privkey.pem" "$SSL/contech-iot.com.privkey.pem" 0600
install_atomic "$LINEAGE/fullchain.pem" "$SSL/api-bridge.fullchain.pem" 0644
install_atomic "$LINEAGE/privkey.pem" "$SSL/api-bridge.privkey.pem" 0600
install_atomic "$LINEAGE/fullchain.pem" "$SSL/fullchain.pem" 0644
install_atomic "$LINEAGE/privkey.pem" "$SSL/privkey.pem" 0600

NGINX_RUNNING="$(docker inspect -f '{{.State.Running}}' contech-nginx 2>/dev/null || true)"
if [ "$NGINX_RUNNING" = "true" ]; then
  if ! docker exec contech-nginx nginx -t >/dev/null; then
    echo "[cert-deploy] nginx configuration test failed after certificate update" >&2
    exit 1
  fi
  docker exec contech-nginx nginx -s reload >/dev/null
  echo "[cert-deploy] reloaded nginx with renewed certificate"
else
  docker start contech-nginx >/dev/null 2>&1 || true
  echo "[cert-deploy] nginx was not running; start requested"
fi

# Refresh the MQTT broker TLS certificate and restart it when running.
if [ -f "$ROOT/scripts/sync-mqtt-certs.sh" ]; then
  echo "[cert-deploy] refreshing MQTT broker certificates" >> "$LOG"
  bash "$ROOT/scripts/sync-mqtt-certs.sh" >> "$LOG" 2>&1 || true
fi
