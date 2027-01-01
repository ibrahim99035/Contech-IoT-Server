#!/bin/sh
#
# Start Mosquitto with the dynamic-security plugin. The plugin block is part
# of mosquitto.conf unconditionally so the broker cannot start without it.
# The state file is created on first boot from the bootstrap admin
# credentials, then kept on persistent storage for backups/restores.
# Passwords are never echoed.

set -eu

ADMIN_USER="${MQTT_DYN_SEC_ADMIN_USERNAME:-contech-dynsec-admin}"
ADMIN_PASSWORD="${MQTT_DYN_SEC_ADMIN_PASSWORD:-}"

DYNSEC_FILE=/mosquitto/data/dynamic-security.json
if [ ! -s "$DYNSEC_FILE" ]; then
  if [ -z "$ADMIN_PASSWORD" ]; then
    echo "[dynsec] ERROR: MQTT_DYN_SEC_ADMIN_PASSWORD is required to initialize dynamic-security state on first boot" >&2
    exit 1
  fi
  echo "[dynsec] initializing dynamic-security state"
  umask 077
  mosquitto_ctrl dynsec init "$DYNSEC_FILE" "$ADMIN_USER" "$ADMIN_PASSWORD"
  chown mosquitto:mosquitto "$DYNSEC_FILE" 2>/dev/null || true
  chmod 600 "$DYNSEC_FILE" 2>/dev/null || true
fi

exec mosquitto -c /mosquitto/config/mosquitto.conf
