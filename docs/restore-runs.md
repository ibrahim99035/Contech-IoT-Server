# Restore drill runs

## 2027-01-01 — scratch drill of the matched backup set

- **Who:** ibrahim@ibrahim-Lenovo-B40-70
- **Run date (UTC):** 2027-01-01T00:32:22Z
- **Dump stamp:** `20270101T003209Z`
- **Scope:** local scratch stack: a source MongoDB 7.0 instance seeded with
  `contech` collections (2 users, 1 apartment, 3 rooms, 2 devices, 1 OTA
  release, 1 guard state), an `/app/ota-releases` volume with two release
  files, and a dynsec file with the admin client plus `board_<roomId>` clients
  and roles for all 3 rooms. Backed up with `scripts/backup-mongo.sh`; restored
  into a separate scratch MongoDB 7.0 instance and a scratch
  `eclipse-mosquitto:2.0.18` broker with the restored dynsec state. No
  production data was touched.
- **Backup set:** `contech-20270101T003209Z.archive.gz` (999 bytes),
  `ota-releases-20270101T003209Z.tar.gz` (224 bytes),
  `dynsec-20270101T003209Z.json` (4329 bytes) — all written under the single
  UTC timestamp above, with `last-backup.json` updated.
- **Measured restore time:** **7.036 seconds** (Mongo restore + OTA archive
  extraction + dynsec install + scratch broker startup/readiness).

### Criterion 1 — per-collection counts equal (E2)

Source and scratch counts were identical (`diff` empty):

```
apartments      1
devices         2
mqttguardstates 1
ota_releases    1
rooms           3
users           2
```

Restored OTA archive files:

```
hw1-slotA-5.0.2.bin 21 bytes
nested/manifest.json 23 bytes
```

### Criterion 2 — every active room has its board client in restored dynsec (E3)

```
board_64c000000000000000000011: client=present role=present
board_64c000000000000000000012: client=present role=present
board_64c000000000000000000013: client=present role=present
active_rooms=3
dynsec_clients=4
dynsec_roles=4
result=PASS
```

### Criterion 3 — a restored board credential connects (E4)

Over TLS against the scratch broker using the restored CA:

```
restored board credential (board_64c000000000000000000011) connects: PASS
wrong board password refused: PASS
```

### Notes

- The backup script produced all three files with the same timestamp and
  would have refused if the API container, Mongo container or dynsec state
  had been missing.
- This run proves the procedure and the backup script on a local scratch
  stack. Repeat the same drill against the production backup set on the VPS
  after deployment and append the production run (date, operator, dump stamp,
  three outputs, measured restore time) here before relying on it for
  disaster recovery.
