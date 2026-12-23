# Offline Room Identifier (`offlineId`)

**Status:** Live in production  
**Feature code:** `f8c444a` — `feat(rooms): add stable offline room identifier`  
**Audience:** Mobile app, firmware, server, QA, and reviewer teams

## 1. Overview

Every room has a server-owned stable identifier used for offline mobile-to-board
provisioning. The app can read it from room responses, forward it to the board,
and fetch it again later by room ID.

- API room field: `offlineId`
- Board configuration / board `POST /set` field: `offline_id`
- Database field: `Room.offlineId`

`offlineId` is **not an authentication secret**. It does not authenticate the
board, the app, or MQTT connections, and it does not replace `pwd` /
`roomPassword`, `mqtt_user`, or `mqtt_pass`.

## 2. Properties

| Property | Value |
|---|---|
| Format | 32-character base64url string |
| Entropy | 24 random bytes |
| Ownership | Generated and stored by the server |
| Uniqueness | Unique across rooms through a partial unique index |
| Lifetime | Fixed for the room lifetime during normal operation |
| Rotation | Not changed by `rotate-credentials` or `update-password` |
| Client input | Client-supplied `offlineId` is rejected |
| Authentication use | None — not an auth secret |
| Feature flag | None — enabled for all rooms |

## 3. Data Model

**File:** `src/models/Room.js`

```js
offlineId: { type: String }
```

- A `pre('validate')` hook assigns `generateOfflineId()` when `offlineId` is
  missing.
- A unique partial index guarantees distinct values for stored strings:

```js
roomSchema.index(
  { offlineId: 1 },
  { unique: true, partialFilterExpression: { offlineId: { $type: 'string' } } }
);
```

- `offlineId` is returned by normal room serialization because it is not a
  credential.

**Generator:** `src/utils/roomOfflineId.js`

```js
crypto.randomBytes(24).toString('base64url')
```

## 4. REST API

### 4.1 Create room

```http
POST /api/rooms-handler/rooms/create
Authorization: Bearer <token>
```

**Authorization:** `protect`, `requireApartmentAccess(ROOM_MANAGE)`, room limits

**Request body:**

```json
{
  "name": "Bedroom",
  "type": "bedroom",
  "apartment": "<apartmentId>",
  "roomPassword": "optional-legacy-secret"
}
```

- Supplying `offlineId` in the request body returns `400`.
- The server generates the room's `offlineId`.

**Response `201`:**

```json
{
  "success": true,
  "message": "Room created successfully",
  "data": {
    "room": {
      "_id": "<roomId>",
      "name": "Bedroom",
      "offlineId": "<32-char-offline-id>",
      "espId": "esp_<roomId>"
    },
    "boardConfig": {
      "offline_id": "<32-char-offline-id>",
      "pwd": "<optional-one-time-room-secret>",
      "mqtt_user": "board_<roomId>",
      "mqtt_pass": "<optional-one-time-mqtt-password>"
    }
  }
}
```

`boardConfig.offline_id` is always present. `pwd`, `mqtt_user`, and `mqtt_pass`
remain optional depending on feature flags and provisioning state. Credential
values are returned once; `offline_id` remains retrievable.

### 4.2 Retrieve by room ID

```http
GET /api/rooms-handler/rooms/:roomId/offline-id
Authorization: Bearer <token>
```

**Authorization:** `protect`, `requireRoomAccess(UNIT_READ)`

Any authenticated user with access to the room can retrieve the value.

**Response `200`:**

```json
{
  "success": true,
  "data": {
    "roomId": "<roomId>",
    "offlineId": "<32-char-offline-id>"
  }
}
```

**Errors:**

| Status | Condition |
|---|---|
| `400` | Invalid room ObjectId |
| `401` | Missing or invalid token |
| `404` | Room does not exist or the user has no room access |
| `500` | Unexpected server or database error |

If an existing room is missing `offlineId`, this endpoint assigns one atomically
and returns it. Concurrent reads converge on the same stored value.

### 4.3 Room lists

`offlineId` is included as `offlineId` in each room item from:

```http
GET /api/rooms-handler/rooms/user/get-all
GET /api/rooms-handler/rooms/apartment/:apartmentId
```

### 4.4 WebSocket room payloads

`offlineId` is included at `room.offlineId` in:

- `fetch-room` → `room-details`
- `fetch-user-rooms` → `user-rooms` (each room item)

### 4.5 Rotate credentials

```http
POST /api/rooms-handler/rooms/:roomId/rotate-credentials
Authorization: Bearer <token>
```

**Authorization:** `protect`, `requireRoomAccess(CREDENTIAL_ROTATE)`

**Body:**

```json
{ "scope": "room" }
```

The response `data.boardConfig` always includes the unchanged `offline_id`
alongside any rotated credential fields.

### 4.6 Update room password

```http
PUT /api/rooms-handler/rooms/:roomId/update-password
Authorization: Bearer <token>
```

This updates the legacy room password only. `offlineId` is unchanged.

### 4.7 Room deletion

Deleting a room removes the Room document and therefore its `offlineId` with it.

## 5. Access Control

| Operation | Permission |
|---|---|
| Read `offlineId` by room ID | `UNIT_READ` |
| Read `offlineId` in room lists / WebSocket payloads | Existing room read access |
| Create room and generate `offlineId` | `ROOM_MANAGE` on apartment |
| Rotate credentials and receive unchanged `offline_id` | `CREDENTIAL_ROTATE` |

Users without access to a room receive `404` from the by-room-ID endpoint.
Only authenticated users with room access can retrieve the value.

## 6. Backfill Script

**File:** `src/scripts/backfillRoomOfflineIds.js`  
**Command:** `npm run backfill:room-offline-ids`

Behavior:

- Finds rooms with missing, `null`, or empty `offlineId`.
- Assigns a generated value using a conditional update.
- Never overwrites an existing value.
- Safe to run repeatedly.
- Logs updated room IDs and a final count.
- Exits non-zero if any update fails.

Production result: **7 rooms updated, 0 failed**.

## 7. Mobile App Integration

1. Read `offlineId` from room responses and `boardConfig.offline_id` from
   create/rotate responses.
2. Forward `offline_id` to the board in the existing Configuration `POST /set`
   request.
3. If the local copy is lost, call:

```http
GET /api/rooms-handler/rooms/:roomId/offline-id
```

and resend `offline_id` to the board. Do not rotate credentials to recover the
offline ID.

4. Treat `offlineId` as an opaque 32-character string. Do not use it for
   authentication.

## 8. Firmware Integration

1. Accept `offline_id` as an optional field in the existing Configuration
   `POST /set` shape.
2. Persist it in NVS with at least 33 bytes (32 characters + NUL); 40 bytes is
   recommended.
3. If `offline_id` is absent, keep the existing stored value.
4. Use `offline_id` for offline mode only.
5. Never use `offline_id` for room or MQTT authentication.

## 9. Testing

**Suites:**

```bash
npm run test:room-offline-id
npm run test:room-secret
```

**Results:**

- `test:room-offline-id`: **30 passed**
- `test:room-secret`: **25 passed**
- Full REST integration suite: passed
- CI lint, secret scan, and integration suites: passed

The offline identifier suite covers:

- Create returns matching `room.offlineId` and `boardConfig.offline_id`
- Client-supplied `offlineId` is rejected and creates no room
- Format is 32-character base64url
- Database stores the returned value
- User and apartment room lists include `offlineId`
- Creator and room member can retrieve the value by room ID
- Unauthenticated request returns `401`
- User without access returns `404`
- Invalid room ID returns `400`
- Identifiers are unique across rooms
- Credential rotation returns the unchanged `offline_id`
- Legacy password update leaves `offlineId` unchanged
- Missing value self-heals and persists
- Repeated reads return the same healed value
- Backfill assigns missing values, skips existing values, and is idempotent

## 10. Files and Responsibilities

| File | Responsibility |
|---|---|
| `src/utils/roomOfflineId.js` | Generates the 32-character base64url offline ID |
| `src/models/Room.js` | Adds `offlineId`, pre-validate generation, unique partial index |
| `src/controllers/control/rooms/createRoom.js` | Rejects/strips client `offlineId`; returns `room.offlineId` and `boardConfig.offline_id` |
| `src/controllers/control/rooms/rotateCredentials.js` | Ensures/persists `offlineId`; returns unchanged `offline_id` |
| `src/controllers/control/rooms/getRoomsByUser.js` | Includes `offlineId` in user room listings |
| `src/controllers/control/rooms/getRoomsByApartment.js` | Includes `offlineId` in apartment room listings |
| `src/controllers/control/rooms/getRoomOfflineId.js` | By-room-ID retrieval, access-controlled self-heal |
| `src/routes/roomRoutes.js` | Mounts `GET /rooms/:roomId/offline-id` behind auth and `UNIT_READ` |
| `src/websockets/handlers/roomUserHandlers.js` | Includes `offlineId` in `room-details` and `user-rooms` payloads |
| `src/scripts/backfillRoomOfflineIds.js` | Idempotent backfill for existing rooms |
| `test/run-room-offline-id.js` | End-to-end offline identifier regression suite |
| `test/run-room-secret.js` | Verifies offline ID in credential responses |
| `package.json` | Scripts for test suite and backfill |
| `.github/workflows/ci.yml` | Runs offline identifier and room-secret suites in CI |

## 11. Documentation

| Document | Content |
|---|---|
| `docs/handoffs/mobile-app-room-credentials.md` | Mobile contract and re-sync flow |
| `docs/handoffs/mobile-app-room-credentials.html` / `.pdf` | Rendered mobile handoff |
| `docs/handoffs/esp-firmware-room-credentials.md` | Firmware storage and usage contract |
| `docs/handoffs/esp-firmware-room-credentials.html` / `.pdf` | Rendered firmware handoff |
| `docs/WEBAPP_SPECIFICATION.md` | Room endpoint and response fields |
| `docs/SPECS-LOCAL-TESTING.md` | Local test endpoint reference |
| `docs/INSTINCT_MESSAGE.md` | Team notification and production verification summary |

## 12. Deployment and Production Verification

**Commits:**

| Commit | Change |
|---|---|
| `f8c444a` | Feature implementation |
| `da9ee36` | Documentation fix for a secret-scanner false positive |
| `404860f` | Production status message for Instinct |
| `84c72af` | Stability clarification |
| `6fcde2d` | Main-branch verification note |

**Production checks:**

- `contech-api` container healthy
- `/health/ready` returns `200`
- Backfill: 7 updated, 0 failed
- Database: 0 rooms missing `offlineId`, 0 duplicates
- Unique partial index present
- Unauthenticated request to the live endpoint returns `401 NO_TOKEN`

## 13. Verification Commands

**Confirm the feature is on `main`:**

```bash
git fetch origin main
git log --oneline origin/main -6
git grep -n "offlineId" origin/main -- src/models/Room.js src/routes/roomRoutes.js
```

**Run the offline identifier suite:**

```bash
MONGODB_URI=mongodb://127.0.0.1:27019/contech_room_offline_id_test npm run test:room-offline-id
```

**Run the backfill:**

```bash
npm run backfill:room-offline-ids
```

## 14. Reviewer Checklist

- [ ] `offlineId` is generated server-side only
- [ ] Client-supplied `offlineId` is rejected
- [ ] Value is 32-character base64url and unique per room
- [ ] `GET /rooms/:roomId/offline-id` requires auth and room access
- [ ] No-access users receive `404`
- [ ] `offlineId` is returned in create, lists, WebSockets, and rotate responses
- [ ] `offlineId` is unchanged by rotate-credentials and update-password
- [ ] Existing rooms were backfilled with no missing or duplicate values
- [ ] Mobile and firmware handoffs match the API contract
- [ ] Tests and CI pass
