#!/usr/bin/env bash
#
# Certbot deploy hook: copy the renewed API/MQTT lineage into nginx's TLS
# directory, restart nginx, and refresh the mosquitto broker certificates.
# Installed by scripts/install-certbot-hooks.sh (the placeholder below is
# replaced with the repository path at install time).

set -euo pipefail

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

cp "$LINEAGE/fullchain.pem" "$SSL/contech-iot.com.fullchain.pem"
cp "$LINEAGE/privkey.pem" "$SSL/contech-iot.com.privkey.pem"
cp "$LINEAGE/fullchain.pem" "$SSL/api-bridge.fullchain.pem"
cp "$LINEAGE/privkey.pem" "$SSL/api-bridge.privkey.pem"
cp "$LINEAGE/fullchain.pem" "$SSL/fullchain.pem"
cp "$LINEAGE/privkey.pem" "$SSL/privkey.pem"
chmod 644 "$SSL"/*.pem 2>/dev/null || true
chmod 600 "$SSL"/*.privkey.pem

docker start contech-nginx >/dev/null 2>&1 || true

# Refresh the MQTT broker TLS certificate and restart it when running.
if [ -f "$ROOT/scripts/sync-mqtt-certs.sh" ]; then
  bash "$ROOT/scripts/sync-mqtt-certs.sh" >> "$LOG" 2>&1 || true
fi
