#!/usr/bin/env bash
#
# Idempotent provisioning of the untracked runtime secrets that docker-compose
# bind-mounts. Safe to run on every deploy: existing Mongo keys/certs are left
# untouched, while the Mosquitto user is re-synced from .env so a changed
# MQTT_PASSWORD cannot leave the broker with a stale hash. This exists so a
# fresh host can rebuild the stack without manual, undocumented steps.
#
# Provisions:
#   - mongodb/keyfile        (replica-set keyFile, mode 400, uid:gid 999)
#   - mosquitto/config/passwd (MQTT credentials from MQTT_USERNAME/MQTT_PASSWORD)
#   - dynsec admin credentials in .env (generated if missing/placeholder)
#   - per-board provisioning flags and API broker identity in .env
#   - mosquitto/certs/*       (TLS cert for the broker, from nginx/ssl)
#   - local-key keyring       (validated; encrypted backup kept outside the repo,
#                              passphrase in a separate private directory)
#   - OTA manifest public key (validated when configured; missing is reported
#                              because OTA uploads fail closed without it)
# and verifies (but does not create) the nginx TLS certificates, which are
# populated by the certbot deploy hook. It also re-asserts ownership of the
# MongoDB data volumes so the broker can run as the unprivileged 999 user.
#
# Values are read from the environment first, then from ./.env. .env is parsed
# with sed rather than sourced, because unquoted URIs containing '&' would be
# mangled by the shell.

set -euo pipefail

cd "$(dirname "$0")/.."
ROOT="$(pwd)"
PROJECT="${COMPOSE_PROJECT_NAME:-$(sed -n 's/^COMPOSE_PROJECT_NAME=//p' .env 2>/dev/null | tail -n1 | sed -e 's/^"//' -e 's/"$//' -e "s/^'//" -e "s/'$//")}"
PROJECT="${PROJECT:-$(basename "$ROOT")}"

log() { printf '[provision] %s\n' "$*"; }

get_env() {
  # Print the last KEY=value line's value, stripping one pair of quotes.
  [ -f .env ] || return 0
  sed -n "s/^$1=//p" .env | tail -n1 | sed -e 's/^"//' -e 's/"$//' -e "s/^'//" -e "s/'$//"
}

set_env() {
  # Persist a value in .env for compose variable substitution and the API.
  key="$1"
  value="$2"
  if [ -f .env ] && grep -q "^${key}=" .env; then
    tmp="$(mktemp .env.XXXXXX)"
    awk -v k="$key" -v v="$value" 'index($0, k "=") == 1 { print k "=" v; next } { print }' .env > "$tmp"
    cat "$tmp" > .env
    rm -f "$tmp"
  else
    printf '%s=%s\n' "$key" "$value" >> .env
  fi
}

# ── 1. MongoDB replica-set keyfile ──────────────────────────────────────────
KEYFILE="mongodb/keyfile"
if [ -s "$KEYFILE" ]; then
  log "mongodb keyfile present"
else
  mkdir -p mongodb
  umask 077
  openssl rand -base64 756 > "$KEYFILE"
  chmod 400 "$KEYFILE"
  chown 999:999 "$KEYFILE" 2>/dev/null || log "WARN: could not chown keyfile to 999:999 (need root)"
  log "created $KEYFILE (mode 400)"
fi

# ── 2. Mosquitto password file ──────────────────────────────────────────────
PASSFILE="mosquitto/config/passwd"
MQTT_USERNAME="${MQTT_USERNAME:-$(get_env MQTT_USERNAME)}"
MQTT_PASSWORD="${MQTT_PASSWORD:-$(get_env MQTT_PASSWORD)}"

if [ -z "${MQTT_USERNAME}" ] || [ -z "${MQTT_PASSWORD}" ]; then
  log "ERROR: MQTT_USERNAME/MQTT_PASSWORD not set (env or .env); cannot provision $PASSFILE"
  exit 1
fi

if [ -s "$PASSFILE" ]; then
  log "mosquitto passwd present; syncing user $MQTT_USERNAME"
else
  log "creating $PASSFILE"
fi

mkdir -p mosquitto/config

# Update/add the configured user. No -c: that recreates the file and deletes
# every other MQTT account. This also keeps the broker in sync when
# MQTT_PASSWORD changes in .env instead of silently keeping the old hash.
docker run --rm \
  -v "$ROOT/mosquitto/config:/mosquitto/config" \
  eclipse-mosquitto:2.0.18 \
  mosquitto_passwd -b /mosquitto/config/passwd "$MQTT_USERNAME" "$MQTT_PASSWORD"

# The official image entrypoint runs `chown -R mosquitto:mosquitto /mosquitto`
# on every start, so the steady state is uid/gid 1883. What matters is that
# the broker can read it; 640 with that ownership is correct.
if chown 1883:1883 "$PASSFILE" 2>/dev/null; then
  chmod 640 "$PASSFILE"
else
  log "WARN: could not chown $PASSFILE to 1883:1883; leaving it mode 644 so the broker can read it"
  chmod 644 "$PASSFILE"
fi

# Fail loudly rather than deploy a broker that cannot read its password file.
if ! docker run --rm -u 1883:1883 --entrypoint sh \
  -v "$ROOT/mosquitto/config:/mosquitto/config:ro" \
  eclipse-mosquitto:2.0.18 \
  -c 'test -r /mosquitto/config/passwd'; then
  log "ERROR: uid 1883 cannot read $PASSFILE; mosquitto will reject all MQTT clients"
  exit 1
fi
log "synced MQTT user $MQTT_USERNAME in $PASSFILE"

# ── 2b. Mosquitto dynamic security admin bootstrap ──────────────────────────
# The broker loads the dynamic-security plugin unconditionally and initializes
# mosquitto/data/dynamic-security.json on first boot from these credentials.
# Generate a password if .env only has the example placeholder or no value, so
# a fresh deploy cannot start a broker that exits waiting for admin credentials.
DYN_USER="${MQTT_DYN_SEC_ADMIN_USERNAME:-$(get_env MQTT_DYN_SEC_ADMIN_USERNAME)}"
case "$DYN_USER" in ""|"<dynsec-admin-username>") DYN_USER="contech-dynsec-admin" ;; esac
DYN_PASS="${MQTT_DYN_SEC_ADMIN_PASSWORD:-$(get_env MQTT_DYN_SEC_ADMIN_PASSWORD)}"
case "$DYN_PASS" in
  ""|"<dynsec-admin-password>")
    DYN_PASS="$(openssl rand -hex 24)"
    log "generated MQTT_DYN_SEC_ADMIN_PASSWORD for dynsec bootstrap"
    ;;
esac
ENV_DYN_USER="$(get_env MQTT_DYN_SEC_ADMIN_USERNAME)"
case "$ENV_DYN_USER" in ""|"<dynsec-admin-username>") set_env MQTT_DYN_SEC_ADMIN_USERNAME "$DYN_USER" ;; esac
ENV_DYN_PASS="$(get_env MQTT_DYN_SEC_ADMIN_PASSWORD)"
case "$ENV_DYN_PASS" in ""|"<dynsec-admin-password>") set_env MQTT_DYN_SEC_ADMIN_PASSWORD "$DYN_PASS" ;; esac
log "dynamic security admin $DYN_USER configured; state initializes on first broker boot"

# Mandatory per-board MQTT provisioning flags. Flags off refuse boards; there
# is no shared-account fallback. Keep both true in the deployed environment.
for flag in MQTT_PER_BOARD_CREDENTIALS_ENABLED MQTT_DYN_SEC_ENABLED; do
  if [ "$(get_env "$flag")" != "true" ]; then
    set_env "$flag" true
  fi
done

# The API connects with its own least-privilege broker identity. Generate the
# credential on first deploy (or replace a placeholder/shared username) so the
# application never falls back to the shared board account.
ENV_API_USER="$(get_env MQTT_API_USERNAME)"
ENV_API_PASS="$(get_env MQTT_API_PASSWORD)"
SHARED_USER="${MQTT_SHARED_USERNAME:-$(get_env MQTT_SHARED_USERNAME)}"
SHARED_USER="${SHARED_USER:-$MQTT_USERNAME}"
SHARED_USER="${SHARED_USER:-contech}"
API_USER="${MQTT_API_USERNAME:-$ENV_API_USER}"
case "$API_USER" in
  ""|"<api-mqtt-username>"|"$MQTT_USERNAME"|"$SHARED_USER"|"contech")
    API_USER="contech-api"
    ;;
esac
API_PASS="${MQTT_API_PASSWORD:-$ENV_API_PASS}"
if [ "$API_USER" != "$ENV_API_USER" ] && [ "$API_USER" = "contech-api" ] && [ -z "${MQTT_API_PASSWORD:-}" ]; then
  ENV_API_PASS=""
  API_PASS=""
fi
case "$API_PASS" in
  ""|"<api-mqtt-password>")
    API_PASS="$(openssl rand -hex 24)"
    log "generated MQTT_API_PASSWORD for the API broker identity"
    ;;
esac
if [ "$(get_env MQTT_API_USERNAME)" != "$API_USER" ]; then set_env MQTT_API_USERNAME "$API_USER"; fi
if [ "$(get_env MQTT_API_PASSWORD)" != "$API_PASS" ]; then set_env MQTT_API_PASSWORD "$API_PASS"; fi
log "API MQTT identity $API_USER configured; dynsec client/role initialized on API boot"

# ── 3. TLS certificates (verify + fan out to the broker) ────────────────────
if [ -s nginx/ssl/contech-iot.com.fullchain.pem ] && [ -s nginx/ssl/contech-iot.com.privkey.pem ]; then
  # Re-assert restrictive modes on every private key (including legacy
  # privkey.pem) so an old hook or manual copy cannot leave one world-readable.
  PRIVATE_KEYS_FIXED=0
  for pem in nginx/ssl/*.pem; do
    [ -f "$pem" ] || continue
    if grep -q -- 'PRIVATE KEY-----' "$pem"; then
      if [ "$(stat -c '%a' "$pem" 2>/dev/null || true)" != "600" ]; then
        chmod 600 "$pem"
        PRIVATE_KEYS_FIXED=$((PRIVATE_KEYS_FIXED + 1))
      fi
    fi
  done
  if [ "$PRIVATE_KEYS_FIXED" -gt 0 ]; then
    log "restricted permissions on $PRIVATE_KEYS_FIXED nginx private key file(s)"
  fi
  log "nginx TLS certs present"
  bash scripts/sync-mqtt-certs.sh
else
  log "WARN: nginx/ssl certs missing; the certbot deploy hook must populate them before 'up'"
fi

# ── 4. OTA manifest signing public key (validate if configured) ─────────────
# Uploads fail closed when this is missing, so absence is safe but reported.
# When set, reject an invalid key before restarting the stack. Only the derived
# key id is logged, never the key value.
OTA_MANIFEST_PUBLIC_KEY="${OTA_MANIFEST_PUBLIC_KEY:-$(get_env OTA_MANIFEST_PUBLIC_KEY)}"
if [ -z "${OTA_MANIFEST_PUBLIC_KEY}" ]; then
  log "WARN: OTA_MANIFEST_PUBLIC_KEY is not configured; OTA release uploads will be rejected until it is set in .env"
else
  if command -v node >/dev/null 2>&1; then
    OTA_KEY_ARGS=(node src/scripts/validateOtaPublicKey.js)
  else
    OTA_KEY_ARGS=(docker run --rm -v "$ROOT:/app:ro" -w /app -e OTA_MANIFEST_PUBLIC_KEY node:22-alpine node src/scripts/validateOtaPublicKey.js)
  fi
  if OTA_KEY_ID=$(OTA_MANIFEST_PUBLIC_KEY="$OTA_MANIFEST_PUBLIC_KEY" "${OTA_KEY_ARGS[@]}" 2>&1); then
    log "OTA_MANIFEST_PUBLIC_KEY validated (key_id $OTA_KEY_ID)"
  else
    log "ERROR: OTA_MANIFEST_PUBLIC_KEY is invalid: $OTA_KEY_ID"
    exit 1
  fi
fi

# ── 5. Local-key keyring (validate, restore-or-create, encrypted backup) ───
# Never overwrite an existing keyring. Generating a fresh key is allowed only
# when no MongoDB data volume exists yet; if a volume exists and keys are
# missing, the helper restores from the encrypted backup or fails the deploy
# before the running stack is torn down.
LOCAL_KEY_CONFIG_DIR="${LOCAL_KEY_CONFIG_DIR:-${HOME}/.config/contech-local-key}"
LOCAL_KEY_PASSPHRASE_DIR="${LOCAL_KEY_PASSPHRASE_DIR:-${HOME}/.config/contech-local-key-passphrase}"
MONGO_VOLUME="${PROJECT}_mongodb-data"
ALLOW_LOCAL_KEY_GENERATE=false
if docker volume inspect "$MONGO_VOLUME" >/dev/null 2>&1; then
  ALLOW_LOCAL_KEY_GENERATE=false
elif docker info >/dev/null 2>&1; then
  # Docker is reachable and the data volume is absent, so this host has no
  # existing encrypted envelopes to orphan.
  ALLOW_LOCAL_KEY_GENERATE=true
else
  log "ERROR: cannot inspect Docker volumes to decide whether local-key generation is safe"
  exit 1
fi

if command -v node >/dev/null 2>&1; then
  LOCAL_KEY_ARGS=(
    "$ROOT/src/scripts/provisionLocalKeyKeyring.js"
    --env-file "$ROOT/.env"
    --backup-dir "$LOCAL_KEY_CONFIG_DIR"
    --passphrase-dir "$LOCAL_KEY_PASSPHRASE_DIR"
  )
  if [ "$ALLOW_LOCAL_KEY_GENERATE" = "true" ]; then
    LOCAL_KEY_ARGS+=(--allow-generate)
  fi
  node "${LOCAL_KEY_ARGS[@]}"
else
  mkdir -p "$LOCAL_KEY_CONFIG_DIR" "$LOCAL_KEY_PASSPHRASE_DIR"
  chmod 700 "$LOCAL_KEY_CONFIG_DIR" "$LOCAL_KEY_PASSPHRASE_DIR" 2>/dev/null || true
  LOCAL_KEY_ARGS=(
    /app/src/scripts/provisionLocalKeyKeyring.js
    --env-file /app/.env
    --backup-dir /config
    --passphrase-dir /passphrase
  )
  if [ "$ALLOW_LOCAL_KEY_GENERATE" = "true" ]; then
    LOCAL_KEY_ARGS+=(--allow-generate)
  fi
  docker run --rm --user "$(id -u):$(id -g)" \
    -v "$ROOT:/app" \
    -v "$LOCAL_KEY_CONFIG_DIR:/config" \
    -v "$LOCAL_KEY_PASSPHRASE_DIR:/passphrase" \
    -w /app \
    -e LOCAL_KEY_BACKUP_PASSPHRASE \
    -e LOCAL_KEY_ENABLED \
    -e LOCAL_KEY_ENC_KEYS \
    -e LOCAL_KEY_ENC_ACTIVE_KEY_ID \
    node:22-alpine \
    node "${LOCAL_KEY_ARGS[@]}"
fi
log "local-key keyring validated; encrypted backup in $LOCAL_KEY_CONFIG_DIR; passphrase in separate directory $LOCAL_KEY_PASSPHRASE_DIR"
log "WARN: keep an off-host copy of the encrypted backup and store its passphrase separately"

# ── 6. MongoDB data-volume ownership (non-root runtime) ─────────────────────
# docker-compose runs mongod as uid:gid 999:999. Existing volumes are already
# 999-owned; this makes a freshly created volume safe on a clean host too. The
# broker image is reused so no extra pull is required.
if docker image inspect mongo:7.0 >/dev/null 2>&1; then
  for vol in mongodb-data mongodb-config; do
    name="${PROJECT}_${vol}"
    if docker run --rm -u 0 -v "${name}:/mnt" --entrypoint chown mongo:7.0 -R 999:999 /mnt >/dev/null 2>&1; then
      log "ensured ownership 999:999 on volume $name"
    else
      log "WARN: could not chown volume $name (continuing)"
    fi
  done
else
  log "mongo:7.0 image not present locally; skipping volume ownership check"
fi
