#!/usr/bin/env bash
#
# Consistent backup for the Compose stack.
#
# Captures one matched set of backups with the same UTC timestamp:
#   1. MongoDB database dump (gzip archive from the running mongo container)
#   2. The persistent OTA releases volume mounted at /app/ota-releases in the API
#   3. The Mosquitto dynamic-security state file (board clients/roles/ACLs)
#
# A database dump without the matching OTA volume or dynsec state is not a
# usable backup: restored rooms would point at missing firmware or broker
# clients. All three are required unless explicitly overridden for a non-dynsec
# deployment. Streams are written to ./mongodb/backups, pruned by retention,
# and optionally copied offsite with rclone when BACKUP_REMOTE is set.
#
# Configuration (env, falling back to ./.env):
#   MONGO_ROOT_USERNAME / MONGO_ROOT_PASSWORD  credentials (default user admin)
#   BACKUP_DB          database to dump            (default: contech)
#   BACKUP_DIR         output directory            (default: mongodb/backups)
#   BACKUP_KEEP        number of archive sets to keep (default: 14)
#   BACKUP_REMOTE      rclone target, e.g. s3:bucket/contech (optional)
#   MONGO_CONTAINER    mongo container             (default: contech-mongodb)
#   API_CONTAINER      API container               (default: contech-api)
#   DYNSEC_FILE        host path to dynamic-security.json
#                      (default: ./mosquitto/data/dynamic-security.json)

set -euo pipefail

cd "$(dirname "$0")/.."

get_env() {
  [ -f .env ] || return 0
  sed -n "s/^$1=//p" .env | tail -n1 | sed -e 's/^"//' -e 's/"$//' -e "s/^'//" -e "s/'$//"
}

CONTAINER="${MONGO_CONTAINER:-contech-mongodb}"
API_CONTAINER="${API_CONTAINER:-contech-api}"
DB="${BACKUP_DB:-contech}"
BACKUP_DIR="${BACKUP_DIR:-mongodb/backups}"
KEEP="${BACKUP_KEEP:-14}"
DYNSEC_FILE="${DYNSEC_FILE:-mosquitto/data/dynamic-security.json}"

USER="${MONGO_ROOT_USERNAME:-$(get_env MONGO_ROOT_USERNAME)}"
USER="${USER:-admin}"
PASS="${MONGO_ROOT_PASSWORD:-$(get_env MONGO_ROOT_PASSWORD)}"
pass_present="${PASS:-}"

if [ -z "$pass_present" ]; then
  echo "[backup] ERROR: MONGO_ROOT_PASSWORD is not set (env or .env)" >&2
  exit 1
fi

if ! docker inspect "$CONTAINER" >/dev/null 2>&1; then
  echo "[backup] ERROR: container '$CONTAINER' not found" >&2
  exit 1
fi

if ! docker inspect "$API_CONTAINER" >/dev/null 2>&1; then
  echo "[backup] ERROR: container '$API_CONTAINER' not found; cannot back up the OTA releases volume" >&2
  exit 1
fi

if [ ! -s "$DYNSEC_FILE" ]; then
  echo "[backup] ERROR: Mosquitto dynamic-security state not found at '$DYNSEC_FILE'" >&2
  echo "[backup]        The broker initializes it on first boot; refusing to write a backup without it." >&2
  exit 1
fi

mkdir -p "$BACKUP_DIR"
TS="$(date -u +%Y%m%dT%H%M%SZ)"
OUT="$BACKUP_DIR/contech-$TS.archive.gz"
OTA_OUT="$BACKUP_DIR/ota-releases-$TS.tar.gz"
DYNSEC_OUT="$BACKUP_DIR/dynsec-$TS.json"

cleanup() {
  if [ ! -s "$OUT" ]; then rm -f "$OUT"; fi
  if [ ! -s "$OTA_OUT" ]; then rm -f "$OTA_OUT"; fi
  if [ ! -s "$DYNSEC_OUT" ]; then rm -f "$DYNSEC_OUT"; fi
}
trap cleanup ERR

echo "[backup] dumping '$DB' from $CONTAINER -> $OUT"
docker exec "$CONTAINER" mongodump \
  --username "$USER" \
  --password "$PASS" \
  --authenticationDatabase admin \
  --db "$DB" \
  --archive --gzip > "$OUT"

if [ ! -s "$OUT" ]; then
  echo "[backup] ERROR: produced an empty Mongo archive" >&2
  exit 1
fi
echo "[backup] wrote $(du -h "$OUT" | cut -f1) Mongo archive"

echo "[backup] archiving OTA releases volume from $API_CONTAINER:/app/ota-releases -> $OTA_OUT"
docker exec "$API_CONTAINER" tar czf - -C /app/ota-releases . > "$OTA_OUT"
if [ ! -s "$OTA_OUT" ]; then
  echo "[backup] ERROR: produced an empty OTA releases archive" >&2
  exit 1
fi
echo "[backup] wrote $(du -h "$OTA_OUT" | cut -f1) OTA archive"

echo "[backup] copying Mosquitto dynamic-security state -> $DYNSEC_OUT"
install -m 600 "$DYNSEC_FILE" "$DYNSEC_OUT"
if [ ! -s "$DYNSEC_OUT" ]; then
  echo "[backup] ERROR: produced an empty dynsec state file" >&2
  exit 1
fi
echo "[backup] wrote dynsec state"

if [ -n "${BACKUP_REMOTE:-}" ] && command -v rclone >/dev/null 2>&1; then
  if rclone copy "$OUT" "$BACKUP_REMOTE" && rclone copy "$OTA_OUT" "$BACKUP_REMOTE" && rclone copy "$DYNSEC_OUT" "$BACKUP_REMOTE"; then
    echo "[backup] copied backup set to $BACKUP_REMOTE"
  else
    echo "[backup] WARN: offsite copy to $BACKUP_REMOTE failed" >&2
  fi
fi

cat > "$BACKUP_DIR/last-backup.json.tmp" <<EOF
{
  "timestamp": "$TS",
  "mongo": "$(basename "$OUT")",
  "ota_releases": "$(basename "$OTA_OUT")",
  "dynsec": "$(basename "$DYNSEC_OUT")"
}
EOF
mv "$BACKUP_DIR/last-backup.json.tmp" "$BACKUP_DIR/last-backup.json"

# Retention: keep the newest $KEEP backup sets (matched timestamps).
kept=0
while IFS= read -r old; do
  [ -n "$old" ] || continue
  kept=$((kept + 1))
  if [ "$kept" -gt "$KEEP" ]; then
    stamp="${old#contech-}"
    stamp="${stamp%.archive.gz}"
    rm -f "$old" \
      "$BACKUP_DIR/ota-releases-$stamp.tar.gz" \
      "$BACKUP_DIR/dynsec-$stamp.json" \
      && echo "[backup] pruned backup set $stamp"
  fi
done < <(ls -1t "$BACKUP_DIR"/contech-*.archive.gz 2>/dev/null || true)

echo "[backup] done"
