#!/usr/bin/env bash
#
# Bootstrap the Mosquitto dynamic-security state file used by per-board MQTT
# credentials. Safe to run repeatedly: an existing file is left untouched.
#
# The broker wrapper also initializes the file on first boot when
# MQTT_DYN_SEC_ENABLED=true. This host-side script is provided for operators
# who want to create the file before starting the stack, and for deployments
# that mount the file read-only or run the broker as a non-root user.
#
# Values are read from the environment first, then from ./.env. Passwords are
# never echoed.

set -euo pipefail

cd "$(dirname "$0")/.."
ROOT="$(pwd)"

log() { printf '[dynsec] %s\n' "$*"; }

get_env() {
  [ -f .env ] || return 0
  sed -n "s/^$1=//p" .env | tail -n1 | sed -e 's/^"//' -e 's/"$//' -e "s/^'//" -e "s/'$//"
}

ADMIN_USER="${MQTT_DYN_SEC_ADMIN_USERNAME:-$(get_env MQTT_DYN_SEC_ADMIN_USERNAME)}"
ADMIN_PASSWORD="${MQTT_DYN_SEC_ADMIN_PASSWORD:-$(get_env MQTT_DYN_SEC_ADMIN_PASSWORD)}"
ADMIN_USER="${ADMIN_USER:-contech-dynsec-admin}"

DYNSEC_FILE="mosquitto/data/dynamic-security.json"

if [ -s "$DYNSEC_FILE" ]; then
  log "dynamic-security state already present; leaving it unchanged"
  exit 0
fi

if [ -z "$ADMIN_PASSWORD" ]; then
  log "ERROR: MQTT_DYN_SEC_ADMIN_PASSWORD is not set (env or .env)"
  exit 1
fi

mkdir -p mosquitto/data

# Run the official image so the dynsec JSON format and PBKDF2 parameters match
# the broker exactly. The password is passed as an argument to mosquitto_ctrl,
# not printed by this script.
docker run --rm \
  -v "$ROOT/mosquitto/data:/mosquitto/data" \
  eclipse-mosquitto:2.0.18 \
  mosquitto_ctrl dynsec init /mosquitto/data/dynamic-security.json "$ADMIN_USER" "$ADMIN_PASSWORD"

chmod 600 "$DYNSEC_FILE" 2>/dev/null || true
if ! chown 1883:1883 "$DYNSEC_FILE" 2>/dev/null; then
  log "WARN: could not chown $DYNSEC_FILE to 1883:1883; the container entrypoint will fix ownership on start"
fi

log "created $DYNSEC_FILE for admin user $ADMIN_USER"
