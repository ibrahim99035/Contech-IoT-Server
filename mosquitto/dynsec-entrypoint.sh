#!/bin/sh
#
# Start Mosquitto with the dynamic-security plugin only when explicitly
# enabled. The default path is the existing password_file-only broker, so
# deploying this image does not change production behaviour.
#
# When enabled, the dynsec state file is created on first boot from the
# bootstrap admin credentials. Passwords are never echoed.

set -eu

if [ "${MQTT_DYN_SEC_ENABLED:-false}" != "true" ]; then
  exec mosquitto -c /mosquitto/config/mosquitto.conf
fi

ADMIN_USER="${MQTT_DYN_SEC_ADMIN_USERNAME:-contech-dynsec-admin}"
ADMIN_PASSWORD="${MQTT_DYN_SEC_ADMIN_PASSWORD:-}"

if [ -z "$ADMIN_PASSWORD" ]; then
  echo "[dynsec] ERROR: MQTT_DYN_SEC_ADMIN_PASSWORD is required when MQTT_DYN_SEC_ENABLED=true" >&2
  exit 1
fi

DYNSEC_FILE=/mosquitto/data/dynamic-security.json
if [ ! -s "$DYNSEC_FILE" ]; then
  echo "[dynsec] initializing dynamic-security state"
  umask 077
  mosquitto_ctrl dynsec init "$DYNSEC_FILE" "$ADMIN_USER" "$ADMIN_PASSWORD"
  chown mosquitto:mosquitto "$DYNSEC_FILE" 2>/dev/null || true
  chmod 600 "$DYNSEC_FILE" 2>/dev/null || true
fi

# Keep one source of truth for the broker settings and append the plugin only
# for the opt-in path.
cp /mosquitto/config/mosquitto.conf /tmp/mosquitto.conf
cat >> /tmp/mosquitto.conf <<'EOF'

# Dynamic security (per-board MQTT credentials)
plugin /usr/lib/mosquitto_dynamic_security.so
plugin_opt_config_file /mosquitto/data/dynamic-security.json
EOF

exec mosquitto -c /tmp/mosquitto.conf
