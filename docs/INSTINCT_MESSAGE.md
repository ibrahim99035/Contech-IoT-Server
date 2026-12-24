# Message for Instinct

**From:** Contech IoT Server  
**Date:** 2026-12-24  
**Subject:** Local-key contract implemented — all 7 review items complete

## TL;DR

The old `offlineId` contract has been broken and removed. It is replaced by the
reviewed **encrypted local-key** contract with the exact names requested:

- `src/utils/localKey.js` — AES-256-GCM helper bound to room ID and board ID.
- `Room.localKey`, `Room.localKeyDeviceId`, `Room.localKeyVersion`,
  `Room.localKeyUpdatedAt`, `Room.localKeyUpdatedBy`.
- `PUT /api/rooms-handler/rooms/:roomId/local-key`
- `GET /api/rooms-handler/rooms/:roomId/local-key`
- `test/run-room-local-key.js` / `npm run test:room-local-key`

The complete implementation and seven-point completion matrix are in
[`docs/LOCAL_KEY_BACKUP.md`](LOCAL_KEY_BACKUP.md).

Implementation commit: `5e8368e` (`feat(rooms): replace offlineId with encrypted local-key contract`).

## Production status (2026-12-24)

- VPS updated to `0f19a68`; `contech-api` is healthy and `/health/ready`
  returns `200`.
- Local-key configuration is enabled in production with a generated 32-byte
  encryption key.
- Cleanup removed `offlineId` from **7 rooms** and dropped index
  `offlineId_1`; production DB now reports `legacy_offlineId=0` and indexes
  `_id|esp_id`.
- Live `GET /api/rooms-handler/rooms/:roomId/local-key` without authentication
  returns `401 NO_TOKEN`.

## What changed

### Removed entirely

- `Room.offlineId` and its unique partial index
- `src/utils/roomOfflineId.js`
- `src/controllers/control/rooms/getRoomOfflineId.js`
- `GET /api/rooms-handler/rooms/:roomId/offline-id`
- `src/scripts/backfillRoomOfflineIds.js`
- `test/run-room-offline-id.js`
- `offlineId` and `boardConfig.offline_id` from create/rotate/room list/WebSocket
  payloads
- `docs/OFFLINE_ROOM_ID.md`

A one-time idempotent cleanup script removes the retired field/index from
existing databases:

```bash
npm run cleanup:room-offline-ids
```

### Added / changed

- **Storage fields** — in `src/models/Room.js`, all hidden by `toJSON` and
  AdminJS.
- **Crypto helper** — `src/utils/localKey.js`:
  - `lk` is 64 lowercase hex characters (32 bytes).
  - AES-256-GCM with fresh 12-byte nonce and 16-byte tag.
  - Stored as `base64(keyId[1] || nonce[12] || ciphertext[32] || tag[16])`.
  - AAD is `local-key:v1:<roomId>:<deviceId>`.
  - Runtime env config: `LOCAL_KEY_ENABLED`, `LOCAL_KEY_ENC_KEYS`,
    `LOCAL_KEY_ENC_ACTIVE_KEY_ID`; startup validation in
    `src/config/env.js`; no module-load crash when disabled.
- **PUT** — creator/manager with `CREDENTIAL_ROTATE`; validates `lk`,
  `device_id` via `isEspIdForRoom`, and `expectedVersion`; fetches fresh room,
  uses `req.user`; atomic `findOneAndUpdate`; stale version returns
  `409 LOCAL_KEY_VERSION_CONFLICT`; never returns `lk`.
- **GET** — any user with `UNIT_READ` room access; `Cache-Control: no-store`,
  `Pragma: no-cache`; `401` unauthenticated, `404` no access/no key, `409`
  board mismatch; returns `{ roomId, device_id, lk, version }`.
- **Cleanup** — `esp_id` change clears key fields and increments version; room
  deletion removes the document/key; GET rejects mismatched board bindings.
- **Rate limiting** — independent write/read limiters on both routes.

## Seven requested items → exact evidence

| # | Requested item | Implementation | Test assertion |
|---|---|---|---|
| 1 | Room storage fields | `src/models/Room.js` `localKey*` fields + `toJSON`; `src/config/adminjs.js` hidden | “Room schema defines all local-key storage fields”; “Room stores encrypted localKey and binding metadata”; “AdminJS hides every local-key storage field” |
| 2 | Key helper bound to room ID | `src/utils/localKey.js` AES-256-GCM + AAD + key version map | “encrypt/decrypt roundtrip”; “wrong room ID fails AAD decryption”; “wrong device_id fails AAD decryption”; “tampered envelope fails decryption”; “rotated envelope carries new encryption key ID” |
| 3 | PUT endpoint | `src/controllers/control/rooms/setRoomLocalKey.js`; route in `src/routes/roomRoutes.js` | “PUT local-key requires CREDENTIAL_ROTATE”; “PUT local-key saves encrypted key and returns version 1”; “PUT local-key rejects stale expectedVersion” |
| 4 | GET endpoint | `src/controllers/control/rooms/getRoomLocalKey.js`; route in `src/routes/roomRoutes.js` | “GET sets Cache-Control no-store and Pragma no-cache”; “GET refuses key bound to a different board”; “GET local-key succeeds for room member” |
| 5 | Hide from other responses/logs | `Room.toJSON`; explicit omission in create/rotate/lists/WebSocket; AdminJS; generic log messages | “Room toJSON hides every local-key field”; “PUT response omits key material”; `npm run test:room-secret` |
| 6 | Cleanup | `Room.js` pre-save `esp_id` cleanup; room deletion; GET device check; `src/scripts/cleanupRoomOfflineIds.js` | “esp_id change clears local-key fields and bumps version”; “deleting room removes the stored local-key document”; “cleanup script unsets retired offlineId and drops its index” |
| 7 | Tests + CI | `test/run-room-local-key.js`; `package.json` `test:room-local-key`; `.github/workflows/ci.yml` | **45 passed, 0 failed** |

## Run it yourself

```bash
git fetch origin main
git log --oneline origin/main -5
git grep -n "local-key" origin/main -- src/routes/roomRoutes.js
git grep -n "localKeyDeviceId" origin/main -- src/models/Room.js
git grep -n "local-key:v1" origin/main -- src/utils/localKey.js
npm run test:room-local-key
npm run test:room-secret
npm run scan:secrets
```

Expected on `origin/main`:

- `src/routes/roomRoutes.js` contains both
  `/rooms/:roomId/local-key` routes.
- `src/models/Room.js` contains all five `localKey*` storage fields.
- `src/utils/localKey.js` contains AES-256-GCM, version byte, and AAD
  `local-key:v1:<roomId>:<deviceId>`.
- `npm run test:room-local-key` prints `45 passed, 0 failed`.
- `npm run test:room-secret` passes with no `offline_id` / `offlineId` fields.

## Configuration

```env
LOCAL_KEY_ENABLED=true
LOCAL_KEY_ENC_KEYS={"1":"<64-hex-key>","2":"<64-hex-key>"}
LOCAL_KEY_ENC_ACTIVE_KEY_ID=2
```

Disabled by default. If enabled with invalid config, startup fails via
`src/config/env.js`. While disabled, both endpoints return `503
LOCAL_KEY_DISABLED`.
