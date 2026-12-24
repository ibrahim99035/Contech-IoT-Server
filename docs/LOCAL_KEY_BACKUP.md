# Encrypted Room Local Key

The retired `offlineId` contract has been replaced by a room-scoped, encrypted
local key. The server stores only an AES-256-GCM envelope, bound by additional
authenticated data (AAD) to the room and board. The plaintext 64-hex key is
returned only by the dedicated no-store endpoint.

This document maps every requested item to the code, endpoint, and test that
implements it. Implementation commit: `5e8368e`
(`feat(rooms): replace offlineId with encrypted local-key contract`).

Production status (2026-12-24): VPS at `0f19a68`, `contech-api` healthy,
`/health/ready` → `200`, local-key enabled, retired field removed from 7 rooms,
`offlineId_1` index dropped, unauthenticated local-key request → `401 NO_TOKEN`.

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
| Offline-ID cleanup | `npm run cleanup:room-offline-ids` |

`lk` is exactly 64 lowercase hexadecimal characters (32 bytes). It is encrypted
with AES-256-GCM using a fresh 12-byte nonce and a 16-byte authentication tag.
The stored value is:

```text
base64(encryptionKeyId[1 byte] || nonce[12 bytes] || ciphertext[32 bytes] || tag[16 bytes])
```

AAD is:

```text
local-key:v1:<roomId>:<deviceId>
```

Changing the room ID, board ID, ciphertext, nonce, tag, or envelope bytes makes
decryption fail. The leading key ID allows encryption-key rotation without
re-encrypting every room immediately.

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
- `src/config/env.js` calls `validateLocalKeyEnv()` during startup. Invalid
  configuration fails startup with a clear error; importing modules never
  throws when the feature is disabled.
- While disabled, both local-key routes return `503` with
  `LOCAL_KEY_DISABLED`.

## Authorization and responses

### PUT

Middleware: `protect` → `requireRoomAccess(CREDENTIAL_ROTATE)` → write rate
limiter → async controller.

- Authenticated creator/manager with `CREDENTIAL_ROTATE` only.
- Validates the room ObjectId, `lk` format, `device_id` ownership against the
  room's `esp_id`/legacy `esp_<roomId>`, and non-negative integer
  `expectedVersion`.
- Fetches a fresh room with `Room.findById(roomId)` and uses `req.user`.
- Encrypts with AAD from the server-owned room ID and validated `device_id`.
- Atomically updates with `localKeyVersion === expectedVersion`. A mismatch
  returns `409 LOCAL_KEY_VERSION_CONFLICT` with `currentVersion`.
- Success `200` returns only `{ roomId, device_id, version }`; it never echoes
  `lk` or the envelope.
- Mismatched `device_id` returns `400 LOCAL_KEY_DEVICE_MISMATCH`.

### GET

Middleware: `protect` → `requireRoomAccess(UNIT_READ)` → read rate limiter →
async controller.

- Any authenticated user with room access.
- Sets `Cache-Control: no-store, max-age=0` and `Pragma: no-cache` on every
  response.
- Missing token → `401`; no room access or no stored key → `404`.
- Stored `localKeyDeviceId` that no longer belongs to the room →
  `409 LOCAL_KEY_DEVICE_MISMATCH`.
- Decrypts only after verifying the board binding and returns
  `{ roomId, device_id, lk, version }`.
- Decryption errors return a generic `500 LOCAL_KEY_DECRYPT_FAILED`; neither
  plaintext nor ciphertext is logged.

## Seven-point completion matrix

| Requested item | Implementation | Regression coverage |
|---|---|---|
| 1. Room storage fields | `Room.localKey`, `localKeyDeviceId`, `localKeyVersion`, `localKeyUpdatedAt`, `localKeyUpdatedBy` in `src/models/Room.js`; hidden in `Room.toJSON` and `src/config/adminjs.js` | “Room schema defines all local-key storage fields”, “Room stores encrypted localKey and binding metadata”, “Room toJSON hides every local-key field”, “AdminJS hides every local-key storage field” |
| 2. Key helper bound to room ID | `src/utils/localKey.js`: 64-hex validation, AES-256-GCM, fresh nonce/tag, version byte, AAD `local-key:v1:<roomId>:<deviceId>`, runtime key map/config validation | “lk validation accepts 64 lowercase hex only”, “encrypt/decrypt roundtrip”, “wrong room ID fails AAD decryption”, “wrong device_id fails AAD decryption”, “tampered envelope fails decryption”, “rotated envelope carries new encryption key ID” |
| 3. PUT endpoint | `src/controllers/control/rooms/setRoomLocalKey.js`, route in `src/routes/roomRoutes.js`; `protect` + `CREDENTIAL_ROTATE` + write limiter; `isEspIdForRoom`; fresh room; atomic `expectedVersion` | “PUT local-key rejects unauthenticated request”, “PUT local-key requires CREDENTIAL_ROTATE”, “PUT local-key rejects mismatched device_id”, “PUT local-key saves encrypted key and returns version 1”, “PUT local-key rejects stale expectedVersion”, “PUT local-key route is rate limited” |
| 4. GET endpoint | `src/controllers/control/rooms/getRoomLocalKey.js`, route in `src/routes/roomRoutes.js`; `protect` + `UNIT_READ` + read limiter; `no-store`; device check | “GET local-key succeeds for creator”, “GET local-key succeeds for room member”, “GET local-key rejects unauthenticated request”, “GET local-key rejects user without room access”, “GET sets Cache-Control no-store and Pragma no-cache”, “GET refuses key bound to a different board”, “GET local-key route is rate limited” |
| 5. Hide from other responses and logs | All local-key fields deleted in `Room.toJSON`, excluded from `createRoom`/`rotateCredentials`/room lists/WebSocket room payloads, hidden in AdminJS; no secret logging in controllers | “Room toJSON hides every local-key field”, “PUT response omits key material”, “Room stores encrypted localKey”, room-secret suite verifies room lists do not expose credentials |
| 6. Cleanup | `Room.js` pre-save hook clears key fields and increments `localKeyVersion` when `esp_id` changes; room deletion removes the document; GET rejects device mismatch; `src/scripts/cleanupRoomOfflineIds.js` removes retired field/index | “esp_id change clears local-key fields and bumps version”, “GET returns 404 after re-pair cleared the key”, “deleting room removes the stored local-key document”, “cleanup script unsets retired offlineId and drops its index” |
| 7. Integration tests + CI | `test/run-room-local-key.js`, `npm run test:room-local-key`, CI step in `.github/workflows/ci.yml` | 45 assertions, all passing against real Express routes and MongoDB |

## Verification commands

```bash
git fetch origin main
git log --oneline origin/main -5
git grep -n "local-key" origin/main -- src/routes/roomRoutes.js
git grep -n "localKeyDeviceId" origin/main -- src/models/Room.js
git grep -n "localKey:v1" origin/main -- src/utils/localKey.js
npm run test:room-local-key
npm run test:room-secret
npm run scan:secrets
```

Expected: the `local-key` PUT and GET routes are present, the storage fields and
AAD prefix are present, and the local-key suite reports 45 passed / 0 failed.

## Retiring the old offlineId contract

Removed files and surfaces: `src/utils/roomOfflineId.js`,
`src/controllers/control/rooms/getRoomOfflineId.js`,
`src/scripts/backfillRoomOfflineIds.js`, `test/run-room-offline-id.js`, the old
`GET /rooms/:roomId/offline-id` route, `offlineId` / `boardConfig.offline_id`
response fields, and the old documentation. After deploying, run the one-time
idempotent cleanup on production:

```bash
npm run cleanup:room-offline-ids
```

It unsets `offlineId` from every room and drops the old `offlineId` index.
