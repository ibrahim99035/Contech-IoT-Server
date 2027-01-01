# Backup and restore

A backup is only usable when the database dump, the OTA release volume and the
Mosquitto dynamic-security state come from the same moment. A database restore
without the matching OTA archive leaves rooms pointing at firmware that is not
there; a database restore without the matching dynsec file leaves every board
pointing at a broker client the broker has never heard of.

## What is captured

`scripts/backup-mongo.sh` writes one matched set under `mongodb/backups/` using
the same UTC timestamp (`YYYYMMDDTHHMMSSZ`) in all three filenames:

| file | source | why |
| --- | --- | --- |
| `contech-<stamp>.archive.gz` | `mongodump` from the Compose `mongodb` container | rooms, users, devices, OTA metadata, guard state |
| `ota-releases-<stamp>.tar.gz` | `/app/ota-releases` in the `contech-api` container | OTA firmware images/manifests served by the API |
| `dynsec-<stamp>.json` | `mosquitto/data/dynamic-security.json` | every board's broker client/role/ACL and the dynsec admin hash |

The script refuses to write a backup if the Mongo container, the API container
or the dynsec state file is missing. It updates `mongodb/backups/last-backup.json`
with the matched filenames, prunes complete sets beyond `BACKUP_KEEP` (default
14), and optionally copies all three files to `BACKUP_REMOTE` with `rclone`.

Configuration is read from the environment or `./.env`:

- `MONGO_ROOT_USERNAME` / `MONGO_ROOT_PASSWORD` (required)
- `BACKUP_DB` (default `contech`)
- `BACKUP_DIR` (default `mongodb/backups`)
- `BACKUP_KEEP` (default `14`)
- `BACKUP_REMOTE` (optional rclone target)
- `MONGO_CONTAINER` (default `contech-mongodb`)
- `API_CONTAINER` (default `contech-api`)
- `DYNSEC_FILE` (default `mosquitto/data/dynamic-security.json`)

`scripts/install-backup-cron.sh` installs the daily 02:15 run. The schedule is
nightly, 14 daily copies retained (add offsite retention in `BACKUP_REMOTE` as
needed), and a restore drill once a quarter. An operator should also alert when
`last-backup.json` is older than 36 hours; a backup job that stopped running
looks identical to a working one until the day it is needed.

## Restore into scratch (never over production to test)

Use a separate MongoDB instance and separate scratch directories. Keep the
source containers untouched.

```bash
STAMP=20270101T003209Z
BACKUP_DIR=mongodb/backups

# 1. Restore the Mongo archive into the scratch database.
docker exec -i <scratch-mongodb-container> \
  mongorestore --gzip --archive --drop < "$BACKUP_DIR/contech-$STAMP.archive.gz"

# 2. Restore the matched OTA release files.
mkdir -p /tmp/scratch-api/ota-releases
tar xzf "$BACKUP_DIR/ota-releases-$STAMP.tar.gz" -C /tmp/scratch-api/ota-releases

# 3. Install the matched dynsec state and start a scratch broker.
install -m 600 "$BACKUP_DIR/dynsec-$STAMP.json" \
  /tmp/scratch-mosquitto/data/dynamic-security.json
docker run -d --name scratch-mosquitto \
  -p 127.0.0.1:28883:8883 \
  -v /tmp/scratch-mosquitto/config:/mosquitto/config:ro \
  -v /tmp/scratch-mosquitto/certs:/mosquitto/certs:ro \
  -v /tmp/scratch-mosquitto/data:/mosquitto/data \
  -v /tmp/scratch-mosquitto/log:/mosquitto/log \
  --entrypoint /usr/sbin/mosquitto \
  eclipse-mosquitto:2.0.18 -c /mosquitto/config/mosquitto.conf
```

The scratch `mosquitto.conf` must load the dynamic-security plugin and point
`plugin_opt_config_file` at the restored `dynamic-security.json`; board clients
will be refused until that file is in place.

## Pass criteria

Prove all three and keep the output:

1. **Per-collection counts are equal** between the source database and the
   scratch restore.
2. **Every active room has its board client in restored dynsec.** Compare the
   room ids read from the restored database with the `board_<roomId>` client
   and role entries in the restored `dynamic-security.json`.
3. **A restored board credential connects.** Connect over TLS with one room's
   `board_<roomId>` username and its password using the scratch broker's CA;
   a wrong password must be refused.

Record the run in [`docs/restore-runs.md`](restore-runs.md) with the date, who
ran it, the dump stamp, the three outputs and the measured restore time.
