# Encrypted Room Local Key

The room local key is a room-scoped secret supplied as 64 lowercase hex
characters (32 bytes). The server stores only an AES-256-GCM envelope, bound
by additional authenticated data (AAD) to the room and board. The plaintext
key is returned only by the dedicated no-store endpoint to authorized callers.

## Contract

| Concept | Exact name |
|---|---|
| Crypto helper | `src/utils/localKey.js` |
| Encrypted stored value | `Room.localKey` |
| Bound board ID | `Room.localKeyDeviceId` |
| Version | `Room.localKeyVersion` |
| Last update time | `Room.localKeyUpdatedAt` |
| Last updating user | `Room.localKeyUpdatedBy` |
| Write endpoint | `PUT /api/rooms-handler/rooms/:roomId/local-key` |
| Read endpoint | `GET /api/rooms-handler/rooms/:roomId/local-key` |
| PUT body | `{ "device_id": "...", "lk": "<64 lowercase hex>", "expectedVersion": 0 }` |
| GET response | `{ "success": true, "data": { "roomId": "...", "device_id": "...", "lk": "<64 lowercase hex>", "version": 1 } }` |
| Test suite | `npm run test:room-local-key` (`test/run-room-local-key.js`) |

`lk` is exactly 64 lowercase hexadecimal characters (32 bytes). It is encrypted
with AES-256-GCM using a fresh 12-byte nonce and a 16-byte authentication tag.
The stored value is:

```text
base64(encryptionKeyId[1 byte] || nonce[12 bytes] || ciphertext[64 bytes] || tag[16 bytes])
```

The ciphertext is 64 bytes because the 64-character hex string is encrypted as
UTF-8. The decoded envelope must be exactly 93 bytes; stored values with any
other length, non-canonical base64, or key ID 0 are rejected as malformed.

AAD is:

```text
local-key:v1:<roomId>:<deviceId>
```

Changing the room ID, board ID, ciphertext, nonce, tag, or envelope bytes makes
decryption fail. The leading key ID allows encryption-key rotation without
rewriting every room immediately.

## Configuration

Read at runtime, not at module load. Disabled by default.

```env
LOCAL_KEY_ENABLED=true
LOCAL_KEY_ENC_KEYS={"1":"<64-hex-key>","2":"<64-hex-key>"}
LOCAL_KEY_ENC_ACTIVE_KEY_ID=2
```

- `LOCAL_KEY_ENC_KEYS` is a JSON object mapping key IDs `1`–`255` to 32-byte
  keys (64 hex characters or 32-byte base64).
- New writes use `LOCAL_KEY_ENC_ACTIVE_KEY_ID`; reads select the key by the
  leading envelope key ID.
- Missing or unusable key material is non-fatal at startup so a deploy cannot
  take down the API. The server logs a warning and starts in degraded mode;
  local-key routes return `503 LOCAL_KEY_NOT_CONFIGURED` until a valid keyring
  is configured. An invalid active key ID starts the process read-only: reads
  using valid keys continue and writes return `503 LOCAL_KEY_NOT_CONFIGURED`.
- While disabled, both local-key routes return `503` with
  `LOCAL_KEY_DISABLED`.

## Backup, restore, and rekey

The database backups do not contain the encryption key material. Before
enabling the feature on a host, create an encrypted off-host backup of the
keyring.

### Deployment provisioning

`scripts/provision-secrets.sh` validates the keyring on every deploy and calls
`src/scripts/provisionLocalKeyKeyring.js`:

- Existing key material is never overwritten.
- If keys are missing and an encrypted backup plus passphrase are available,
  the keyring is restored from that backup.
- If keys and backup are both missing, a fresh key ID 1 is generated only when
  no existing MongoDB data volume is present.
- The encrypted backup is created or refreshed atomically in
  `~/.config/contech-local-key/keyring-backup.json` (mode `600`), and its
  restore is verified without printing secrets.
- The passphrase is stored separately from the encrypted backup, in
  `~/.config/contech-local-key-passphrase/backup-passphrase.txt` (mode `600`;
  its directory is mode `700`). Override the backup directory with
  `LOCAL_KEY_CONFIG_DIR` / `--backup-dir` and the passphrase directory with
  `LOCAL_KEY_PASSPHRASE_DIR` / `--passphrase-dir`; the two directories must be
  different. The passphrase still comes from `LOCAL_KEY_BACKUP_PASSPHRASE` when
  set (for example from a secret manager). A legacy co-located
  `backup-passphrase.txt` inside the backup directory is moved to the separate
  passphrase directory on the next provisioning run.
- Existing backups are never replaced when their passphrase is missing or does
  not decrypt them.
- Keep at least one encrypted backup copy off-host and store the passphrase in
  separate secure storage.

### Manual backup and restore

```bash
LOCAL_KEY_BACKUP_PASSPHRASE='<passphrase>' \
  npm run local-key:backup -- --out /secure/path/local-key-backup.json
```

The backup is AES-256-GCM encrypted with a scrypt-derived key. The passphrase
may be piped on stdin instead of set in the environment. Store the backup and
passphrase separately, outside the repository and production host.

Restore into a mode-0600 env fragment (key material is never printed):

```bash
LOCAL_KEY_BACKUP_PASSPHRASE='<passphrase>' \
  npm run local-key:restore -- \
  --in /secure/path/local-key-backup.json \
  --out /secure/path/local-key.env
```

To rewrap stored envelopes to the active key ID:

```bash
npm run local-key:rekey -- --from 1            # dry-run
npm run local-key:rekey -- --from 1 --apply    # rewrite envelopes
```

The rekey command preserves `lk` and `localKeyVersion`; it only changes the
stored envelope and leading key ID. Keep old keys in `LOCAL_KEY_ENC_KEYS` until
the rekey reports zero remaining envelopes for them.

## Authorization and responses

### PUT

Middleware: `protect` → `requireRoomAccess(CREDENTIAL_ROTATE)` → write rate
limiter → async controller.

- Requires `CREDENTIAL_ROTATE` (room owner/manager or platform admin).
- Validates the room ObjectId, `lk` format, `device_id` ownership against the
  room's persisted `esp_id` (with the legacy `esp_<roomId>` alias accepted only
  when the room has no custom persisted board ID), and non-negative integer
  `expectedVersion`.
- Encrypts with AAD from the server-owned room ID and validated `device_id`.
- `expectedVersion: 0` atomically creates only when the room has no stored key,
  including after re-pairing incremented `localKeyVersion`. Updates to an
  existing key require the exact `localKeyVersion`. A mismatch returns
  `409 LOCAL_KEY_VERSION_CONFLICT` with `currentVersion`.
- Success `200` returns only `{ roomId, device_id, version }`; it never echoes
  `lk` or the envelope.
- Mismatched `device_id` returns `400 LOCAL_KEY_DEVICE_MISMATCH`.

### GET

Middleware: `protect` → `requireRoomAccess(DEVICE_CONTROL)` → read rate
limiter → async controller.

- Requires `DEVICE_CONTROL`, so residents, operators, owners, managers, and
  platform admins with room access can read; viewers receive `403`.
- Sets `Cache-Control: no-store, max-age=0` and `Pragma: no-cache` on every
  response.
- Missing token → `401`; no room access or no stored key → `404`.
- Stored `localKeyDeviceId` that no longer belongs to the room →
  `409 LOCAL_KEY_DEVICE_MISMATCH`.
- Missing encryption key for the stored envelope →
  `503 LOCAL_KEY_KEY_UNAVAILABLE`.
- Decryption failures return a generic `500 LOCAL_KEY_DECRYPT_FAILED`; neither
  plaintext nor ciphertext is logged.

Removing a user's access blocks future reads immediately. Rotating a disclosed
key requires saving a new `lk` through the versioned PUT endpoint.

### Board delivery

The server does not push `lk` to boards. The mobile app reads `lk` through
`GET /local-key` or supplies a new value through `PUT /local-key`, then sends
that value to the board through the board configuration `POST /set` flow
alongside `pwd`, `mqtt_user`, and `mqtt_pass`. Firmware stores `lk` in NVS and
never echoes it. See the mobile and ESP firmware handoffs for the wire contract.

## Re-pair and deletion

- Changing `esp_id` clears local-key fields and increments `localKeyVersion`,
  for both document saves and query updates (`updateOne`, `updateMany`,
  `findOneAndUpdate`, `findByIdAndUpdate`). Resubmitting the same `esp_id` in a
  whole-document update leaves the key and version untouched.
- After re-pair, `GET` returns `404`; a new key can be created with
  `PUT expectedVersion: 0` and receives the next monotonic version.
- Deleting a room removes its stored local key.
- Local-key fields are hidden from normal serialization, AdminJS, room lists,
  room creation/rotation responses, WebSocket payloads, and legacy admin
  apartment detail responses.

## Verification

```bash
npm run test:room-local-key
npm run test:room-secret
node scripts/scan-secrets.js
```
