# OTA Firmware Server Handoff

**Audience:** Instinct (mobile/firmware coordination), Mahmoud/firmware

**Date:** 2026-12-25
**Status:** Implemented and deployed with fail-closed signature enforcement; admin-only OTA management with MQTT-over-TLS firmware delivery.

This replaces the earlier OTA questionnaire. The server-side contract below is
implemented; please pass it to firmware and the app team. There is no app-side
OTA screen or trigger endpoint yet — management stays in the admin tools until
Instinct confirms what the app needs.

## 1. Transport and topics

OTA uses MQTT over TLS on port **8883 only** (`mqtt.contech-iot.com`). Boards
publish requests and diagnostics on their effective board-id topic tree (custom
`Room.esp_id` when set, otherwise `esp_<roomId>`):

| Direction | Topic | Payload |
|---|---|---|
| Board -> server | `home-automation/esp/{boardId}/ota/req` | 18-byte binary request frame |
| Board -> server | `home-automation/esp/{boardId}/diag` | JSON diagnostic object |
| Server -> board | `home-automation/esp/{boardId}/ota/check` | Trigger hint (currently `"1"`; board ignores payload content) |
| Server -> board | `home-automation/esp/{boardId}/ota/res/manifest` | Exact 120-byte signed manifest |
| Server -> board | `home-automation/esp/{boardId}/ota/res/chunk` | 4-byte LE offset + image bytes |

All server OTA publishes use **QoS 1 and `retain=false`**. The board ACL can
publish only its own `ota/req` and `diag` topics and can subscribe to its own
`ota/check`, `ota/res/manifest`, and `ota/res/chunk`; it cannot publish those
response topics. There is **no OTA progress or status topic**. Unexpected or
malformed requests, unsupported hardware revisions, missing releases, and
corrupted stored releases are answered with **silence**; no error payload is
ever published.

## 2. Binary wire contract

### 18-byte request frame

All multi-byte integers are little-endian.

| Offset | Size | Field | Notes |
|---|---|---|---|
| 0 | 4 | Magic | ASCII `CTR1` |
| 4 | 1 | Type | `1` = manifest request, `2` = chunk request |
| 5 | 1 | Slot | `0` = A, `1` = B |
| 6 | 2 | `hw_rev` | uint16; server supports `1` only |
| 8 | 4 | Running version | Packed uint32: `(major << 24) \| (minor << 16) \| patch` |
| 12 | 4 | Chunk offset | uint32 byte offset into image; `0` for manifest request |
| 16 | 2 | Chunk `max_len` | uint16 requested bytes; `0` for manifest request |

Firmware displays the running version as `major.minor.patch` (`major` 0-255,
`minor` 0-255, `patch` 0-65535). Chunk data is capped by the server at **1024
image bytes** regardless of a larger `max_len`; a smaller `max_len` is honored.
Chunk payloads are `offset` (uint32 LE) followed by 1..1024 bytes. Requests at
or beyond the image size, with `max_len = 0`, for an inactive/wrong session, or
for a different slot are ignored.

### 120-byte signed manifest

| Offset | Size | Field | Notes |
|---|---|---|---|
| 0 | 8 | Magic | ASCII `CTOTAM1\0` |
| 8 | 4 | `key_id` | uint32 LE; first four bytes of SHA-256 over the 65-byte uncompressed P-256 public point, read as LE |
| 12 | 2 | `hw_rev` | uint16 LE; must be `1` |
| 14 | 2 | Flags | uint16 LE; only bit 0 (`0x0001`, allow downgrade hint) is valid; other bits rejected |
| 16 | 4 | Packed version | uint32 LE |
| 20 | 4 | Image size | uint32 LE |
| 24 | 32 | Image SHA-256 | Raw 32-byte digest |
| 56 | 64 | ECDSA P-256 signature | Raw `r \|\| s` (IEEE P1363) over SHA-256 of bytes 0-55 |

The server never creates or re-signs manifests: it stores and serves the exact
120-byte manifest uploaded by an admin.

### Limits and validation

| Item | Rule |
|---|---|
| Hardware revision | `hw_rev = 1` only |
| Maximum image size | 520,192 bytes (`0x7F000`), non-zero, multiple of 4 |
| Chunk size | 1..1024 image bytes per response |
| Upload files | Exactly three same-base-name files: `<name>.bin`, `<name>.manifest`, `<name>.json` |
| Metadata JSON required fields | `hw_rev`, `slot` (`"A"`/`"B"`/`0`/`1`), `version_packed`, `size`, `sha256`, `key_id` |
| Metadata cross-checks | JSON must match manifest and `.bin` length/SHA-256/key id; unknown JSON fields are ignored |
| Signature verification | Always required; missing `OTA_MANIFEST_PUBLIC_KEY` rejects uploads with `503` (`OTA_MANIFEST_PUBLIC_KEY_MISSING`) and malformed keys reject with `500` (`OTA_MANIFEST_PUBLIC_KEY_INVALID`) |
| Invalid signature / key id | Invalid ECDSA signature, wrong `key_id`, or unsupported key material is rejected (`400`, `OTA_SIGNATURE_INVALID`) |
| Duplicate release | Same `(hw_rev, slot, version_packed)` is rejected with `409` |

The public key may be PEM (`BEGIN PUBLIC KEY`) or a 65-byte uncompressed P-256
point in hex (64-byte `x || y` also accepted). Set `OTA_MANIFEST_PUBLIC_KEY` in
the deployment `.env` to the firmware signing public key. Uploads fail closed
until it is configured and valid; `scripts/provision-secrets.sh` validates the
configured key on deploy (logging only the derived key id) and warns when it is
missing.

## 3. Serving, triggers, and completion

- A release is selected as the newest `version_packed` for the exact
  `(hw_rev, slot)` requested by the board. Slots A and B are isolated.
- The request frame's running version is compared with the selected release:
  a newer release is served; an equal or older release is served only when the
  manifest's allow-downgrade flag (`0x0001`) is set. Otherwise the request is
  answered with silence and the room records the skipped decision.
- Uploaded artifacts live on the persistent `ota-releases` volume (container
  path `/app/ota-releases`, override with `OTA_RELEASES_DIR`). MongoDB stores
  only release metadata in `OtaRelease`. Stored manifest and image are re-read
  and re-verified whenever a manifest is served; a tampered/corrupted/missing
  file is refused with silence. Chunks are read from disk per request against
  the image's verified file identity instead of retaining a full image buffer
  per room; a file changed mid-transfer is refused and the session is dropped.
- Every OTA publish uses QoS 1 with a broker confirmation callback. Trigger
  results report success only after broker acceptance (timeout
  `OTA_PUBLISH_CONFIRM_TIMEOUT_MS`, default 5000 ms). If the broker rejects an
  online trigger publish, that room's result is recorded as
  `mqtt_unavailable` with `published: false` and the rest of a multi-room
  batch still runs; a manifest/chunk response is simply not sent.
- An admin trigger publishes `ota/check` immediately for an online board. For
  an offline board one pending trigger is stored per room and replayed once
  when that board next sends `diag`. Repeated triggers within the cooldown
  reuse the existing trigger (`OTA_TRIGGER_COOLDOWN_MS`, default 5000 ms).
  Pending triggers expire after `OTA_PENDING_TRIGGER_TTL_MS` (default 86400000
  ms / 24 h) and are not replayed after expiry. Expired entries are pruned
  before status/trigger/diag handling and by a MongoDB TTL index.
- Completion is inferred **only** from `diag`: when the board reports `fw`
  matching the served release version and `slot` matching the served slot, the
  server records completion on the release observation and clears the active
  session. Repeated `diag` messages with a non-matching `fw` or slot do not
  complete or clear an active transfer session.
- Active transfer sessions expire after inactivity (`OTA_SESSION_IDLE_TIMEOUT_MS`,
  default 120000 ms). Duplicate manifest requests while the same session is
  active resend the manifest and reuse the session; a request for a different
  release/slot replaces the session.
- Active sessions, pending triggers, recent-trigger cooldown state and board
  observations are persisted in MongoDB (`OtaRoomState` and
  `OtaPendingTrigger`) so they survive an API restart/deployment or a
  mid-update restart. On boot the state is loaded lazily on the first OTA
  request/status call and expired sessions/pending triggers are pruned before
  use.

## 4. Admin tools

### AdminJS page (session-authenticated)

- Page: `/admin/pages/ota` (login through `/admin/login`).
- Page API: `/admin/api/pages/ota` (same admin session cookie).
- Capabilities: list releases, upload the three release files, trigger one or
  more room IDs, inspect active sessions/pending triggers/recent triggers/board
  observations, filter status by room ID, and delete a release.
- The page handler re-checks the `User` document on every request, so only an
  active admin account can use it. Uploads are sent as multipart fields `bin`,
  `manifest`, and `json`; temporary upload files are removed after each request.

### Admin REST endpoints (Bearer JWT, admin role)

All endpoints are under `/admin/dashboard/ota` and require an admin bearer
token (`401` unauthenticated, `403` non-admin):

| Method | Path | Purpose |
|---|---|---|
| `POST` | `/releases` | Upload multipart `.bin`, `.manifest`, `.json` (`201`) |
| `GET` | `/releases?hw_rev=&slot=` | List releases |
| `GET` | `/releases/:id` | Get one release |
| `DELETE` | `/releases/:id` | Delete release metadata and stored files |
| `POST` | `/trigger` | Body `{ roomId }` or `{ roomIds: [...] }`; triggers a check |
| `GET` | `/status?roomId=` | Sessions, pending/recent triggers, observations, limits |
| `GET` | `/status/:roomId` | Same status for one room |

Swagger UI/JSON under `/api-docs` is disabled in production/deployment and
returns `404` at nginx as well. It remains a development aid only.

## 5. Validation status

- `npm run test:ota` covers the 18-byte request and 120-byte manifest codecs,
  mandatory ECDSA verification, fail-closed missing/invalid key rejection,
  strict upload validation, version/downgrade policy, release selection/slot
  isolation, disk-backed chunk offsets and byte fidelity, corrupted-file and
  mid-transfer tamper refusal, broker-confirmed publishes, per-room trigger
  failure isolation, triggers and offline replay with TTL expiry, persisted
  session/pending-trigger reload across restarts, non-completion `diag` session
  retention, matching-completion clearing, session timeout, AdminJS page
  handler authorization/CRUD/temp-file cleanup, board ACL boundaries, and
  QoS 1 / `retain=false` publishes.
- `npm run test:room-local-key` and the rest/local-key/MQTT provisioning suites
  remain green alongside OTA.
- Production checks after deployment: `/health/ready` returns `200`,
  `/api-docs*` returns `404`, unauthenticated OTA admin REST returns `401`,
  AdminJS OTA page requires an admin session, and the `ota-releases` volume is
  mounted.
- Not yet run: physical board/bench OTA end-to-end and failure-path testing
  (power loss, corrupt flash, rollback) — non-blocking for server deployment.
  No mobile-app OTA UI is included; tell us if the app needs status/trigger
  screens.
