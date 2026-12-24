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
UTF-8. The decoded envelope is 93 bytes.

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
- Missing/unusable key material fails startup because no stored envelope can be
  read. An invalid active key ID starts the process in read-only mode: reads
  using valid keys continue and writes return `503 LOCAL_KEY_NOT_CONFIGURED`.
- While disabled, both local-key routes return `503` with
  `LOCAL_KEY_DISABLED`.

## Backup, restore, and rekey

The database backups do not contain the encryption key material. Before
enabling the feature on a host, create an encrypted off-host backup of the
keyring:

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
  room's `esp_id`/legacy `esp_<roomId>`, and non-negative integer
  `expectedVersion`.
- Encrypts with AAD from the server-owned room ID and validated `device_id`.
- Atomically updates with `localKeyVersion === expectedVersion`. A mismatch
  returns `409 LOCAL_KEY_VERSION_CONFLICT` with `currentVersion`.
- Success `200` returns only `{ roomId, device_id, version }`; it never echoes
  `lk` or the envelope.
- Mismatched `device_id` returns `400 LOCAL_KEY_DEVICE_MISMATCH`.

### GET

Middleware: `protect` → `requireRoomAccess(CREDENTIAL_ROTATE)` → read rate
limiter → async controller.

- Requires `CREDENTIAL_ROTATE`; residents, viewers, and operators receive
  `403`.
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

## Re-pair and deletion

- Changing `esp_id` clears local-key fields and increments `localKeyVersion`.
- Deleting a room removes its stored local key.
- Local-key fields are hidden from normal serialization, AdminJS, room lists,
  room creation/rotation responses, WebSocket payloads, and legacy admin
  apartment detail responses.

## Verification

```bash
npm run test:room-local-key
npm run test:room-secret
npm run scan:secrets
```
