# Message for Instinct

**From:** Contech IoT Server  
**Date:** 2026-12-22  
**Subject:** Stable offline room ID is live — mobile and firmware contract

## TL;DR

Every room now has a stable `offlineId` that the mobile app can forward to the
board for offline mode and retrieve again by room ID if the local copy is lost.
It is fixed for the room's lifetime, is not an authentication secret, and is
available to any authenticated user with access to the room.

- No feature flag. It is live for all new rooms and backfilled for existing
  rooms.
- Old apps and firmware keep working; the changes are additive.
- `offlineId` is not rotated by `rotate-credentials` or `update-password`.
- Only authenticated users with room access can read it.

## Production status (2026-12-22)

- Deployed to the production VPS; `contech-api` is healthy and
  `/health/ready` returns `200`.
- Existing rooms backfilled: **7 updated, 0 failed**.
- Production DB verified: **0 rooms missing `offlineId`, 0 duplicates**, unique
  partial index present.
- Live endpoint verified: `GET /api/rooms-handler/rooms/<roomId>/offline-id`
  returns `401 NO_TOKEN` without authentication.

## Verification: the offlineId feature is on `main` (2026-12-22)

The feature is committed and pushed to `main`. The current remote head is
`84c72af`; the feature commit is `f8c444a`
(`feat(rooms): add stable offline room identifier`).

Files present on `origin/main`:

- `src/utils/roomOfflineId.js`
- `src/controllers/control/rooms/getRoomOfflineId.js`
- `src/scripts/backfillRoomOfflineIds.js`
- `test/run-room-offline-id.js`

Verify directly:

```bash
git fetch origin main
git log --oneline origin/main -6
git grep -n "offlineId" origin/main -- src/models/Room.js src/routes/roomRoutes.js
```

Expected: `f8c444a` is in the log, `Room.js` contains `offlineId`, and
`roomRoutes.js` contains `/rooms/:roomId/offline-id`.

Production is running code that includes `f8c444a` (VPS HEAD is `da9ee36`, a
later docs-only commit), and `GET /api/rooms-handler/rooms/:roomId/offline-id`
is live. If a checkout does not show the feature, it is stale or on another
branch — run `git fetch origin main` and check `origin/main`, not just the last
commit (`84c72af` is docs-only).

## Clarification: offlineId stability (2026-12-22)

Instinct's note that `offlineId` "is regenerated if lost" is accurate, with
context:

- `offlineId` is random and stored by the server. Normal use, credential
  rotation, and password updates never change it.
- A new value is generated only if the stored field is missing, unset, null, or
  empty (self-heal/backfill for legacy rooms). The old value cannot be recovered
  in that data-loss case.
- The "would invalidate every existing blob" implication applies only if
  `offlineId` is used as encryption AAD. The offline-ID task does not use it
  that way, and no existing blobs depend on `offlineId`.
- No change is required for the offline-ID task. It is complete.

## Exact REST contract

### Create room

`POST /api/rooms-handler/rooms/create`

```json
{
  "success": true,
  "data": {
    "room": {
      "_id": "<roomId>",
      "name": "Bedroom",
      "espId": "esp_<roomId>",
      "offlineId": "<32-char-offline-id>"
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

`boardConfig` now always contains `offline_id`. `pwd`, `mqtt_user`, and
`mqtt_pass` remain optional depending on feature flags and provisioning state.

### Retrieve by room ID

Any authenticated user with access to the room can call:

```http
GET /api/rooms-handler/rooms/:roomId/offline-id
Authorization: Bearer <token>
```

Response `200`:

```json
{
  "success": true,
  "data": {
    "roomId": "<roomId>",
    "offlineId": "<32-char-offline-id>"
  }
}
```

- `401` without a token.
- `404` if the room does not exist or the user has no access.
- `400` for an invalid room ID.

The same `offlineId` is also included in:

- `GET /api/rooms-handler/rooms/user/get-all`
- `GET /api/rooms-handler/rooms/apartment/:apartmentId`
- WebSocket `room-details` and `user-rooms` payloads

### Rotate credentials

`POST /api/rooms-handler/rooms/:roomId/rotate-credentials` now includes the
unchanged `offline_id` in `boardConfig` alongside any rotated credentials.

## What mobile needs to do

1. Read `offlineId` from room responses and `boardConfig.offline_id` from
   create/rotate responses.
2. Forward `offline_id` in the existing board Configuration `POST /set` request.
3. If the local copy is lost, call
   `GET /api/rooms-handler/rooms/:roomId/offline-id` and resend `offline_id` to
   the board. Do not rotate credentials just to recover the offline ID.
4. Treat it as an opaque 32-character string. Do not use it for authentication.

## What firmware needs to do

1. Accept `offline_id` as an optional field in the existing `POST /set` shape.
2. Persist it in NVS with a 33-byte minimum buffer (40 bytes recommended).
3. If `offline_id` is absent, keep the existing stored value.
4. Use it in offline mode only; never use it for room or MQTT authentication.

Full details are in the updated handoffs:
`docs/handoffs/mobile-app-room-credentials.md` and
`docs/handoffs/esp-firmware-room-credentials.md`. Full feature documentation:
`docs/OFFLINE_ROOM_ID.md`.

---

# Previous message: AWS migration is planned only — please inform Mahmoud

**From:** Contech IoT Server  
**Date:** 2026-12-19  
**Subject:** AWS migration is planned only — please inform Mahmoud

## TL;DR

We have a complete plan to move all Contech server infrastructure from the
current VPS to AWS. **It is a plan only: nothing has been migrated, no cutover
date is set, and no app, firmware or landing change is needed now.**

Please **inform Mahmoud** that the AWS migration is planned and share
[`docs/AWS_MIGRATION_PLAN.md`](./AWS_MIGRATION_PLAN.md).

## What is planned

- Move the API, MongoDB, Redis, Mosquitto MQTT, nginx/TLS, secrets, CI/CD,
  DNS, backups and observability to AWS, starting on free-tier resources
  (single `t3.micro` EC2, 30 GB gp3) with a paid/HA phase later.
- Public hostnames and ports stay the same:
  `api-bridge.contech-iot.com` (HTTPS/WSS) and
  `mqtt.contech-iot.com:8883` (MQTT over TLS).
- App REST/Socket.IO contracts, feature flags and device firmware behaviour
  do not change.

## Current production state (unchanged)

- `ORG_MANAGEMENT_ENABLED=true`; `ORG_BILLING_ENABLED=false`,
  `ORG_INVITES_ENABLED=false`.
- Voice flags remain off; voice endpoints stay `404`.
- Public site metrics remain off (`404 PUBLIC_METRICS_DISABLED`).
- No AWS resources have been created; the VPS is still the live host.

## What Instinct needs to do

1. **Inform Mahmoud** that the AWS migration is planned and send him
   `docs/AWS_MIGRATION_PLAN.md`. Clarify that it is not executed yet.
2. No app or firmware change now.
3. Confirm the app and firmware use the hostnames (not a hardcoded IP) for
   the API and MQTT; a cutover will change DNS to a new IP.
4. Wait for a separate cutover notice before changing anything. At cutover,
   devices reconnect to the same hostname and port; no re-flash is expected.
5. Voice linking, plans, org management and room/MQTT contracts are unchanged.

---

# Previous message: Voice assistants are assistant-facing — no app change required

**From:** Contech IoT Server  
**Date:** 2026-12-12  
**Subject:** Voice assistants are assistant-facing — no app change required

## TL;DR

Google Home and Alexa voice control is implemented on the server but **disabled**
(`VOICE_GOOGLE_ENABLED=false`, `VOICE_ALEXA_ENABLED=false`). No app binary change
is required, and there is no new app-facing REST contract.

When it is enabled:

- Users link their Contech account through a server-hosted OAuth consent page.
  The app never sees or stores assistant tokens.
- Every voice command re-runs the same household permissions as the app. A
  linked assistant cannot control a device the user cannot control.
- v1 covers lights and switches only: on/off, brightness, and color when the
  hardware supports it.
- Device names, room names and `nicknames` (including Arabic) are used for
  discovery, so keep them user-editable and non-empty.

Voice endpoints (`/api/voice/oauth/*`, `/api/google-assistant/fulfillment`,
`/api/voice/alexa`) are assistant/console-facing and gated. Do not call them
from the app. While the flags are off they answer `404`/`invalid_client`;
existing app endpoints are unchanged.

## What Instinct needs to do

1. Nothing for v1. Keep the current app and device/room flows as they are.
2. Do not remove or blank device/room names or nicknames; assistants use them
   to resolve spoken commands.
3. If you add a device-type filter or "controllable" badge, note that voice
   exposes only lights, switches and outlets.
4. Do not surface assistant access or refresh tokens in the app. Linking and
   unlinking happen in the Google Home / Alexa app.
5. If a “Connected accounts” screen is planned, wait for a dedicated app
   endpoint; none is part of v1.

---

# Previous message: plans and public metrics

**From:** Contech IoT Server  
**Date:** 2026-12-11  
**Subject:** Plans and public metrics are server-driven — additive, no app binary change

## TL;DR

`GET /api/subscription/plans` now returns `currency` and `descriptionAr` in
addition to the existing `limits` and `badge`. Treat those fields as the source
of truth; do not hardcode USD, English-only copy, or numeric limits in the app.

`GET /api/public/site-metrics` now exists but is **disabled in production**
(`404 PUBLIC_METRICS_DISABLED`). If you show a metrics section, hide it on
`404`, any failure, an empty response, or all-zero values. There is no fallback
snapshot.

The changes are additive. Old clients keep working. No app binary update is
required for compatibility; the work below is about not overriding server data.

## Plan contract

```http
GET /api/subscription/plans
```

No auth. Returns active, public plans sorted by price ascending:

```json
{
  "success": true,
  "message": "Plans retrieved successfully",
  "data": [
    {
      "name": "free",
      "description": "Basic plan with essential features",
      "descriptionAr": "خطة أساسية بالمميزات الأساسية",
      "price": 0,
      "currency": "USD",
      "billingCycle": "monthly",
      "features": ["Basic Support"],
      "trialPeriod": 0,
      "limits": {
        "apartments": { "owned": 1, "memberships": 2 },
        "members": { "perApartment": 3 },
        "rooms": { "perApartment": 3 },
        "devices": { "perRoom": 2 },
        "tasks": { "perDevice": 5, "totalPerUser": 10 }
      }
    }
  ]
}
```

Rules:

- Format `price` with `currency` from the same object. `currency` may not be USD.
- Arabic locale: use `descriptionAr` when present, otherwise `description`.
- Render a highlight only when `badge === "most_popular"`. The server owns it.
- Render numeric limits from `limits`; they are admin-edited and can change
  without a release.
- If the call fails, show an error state instead of cached or hardcoded plans.
- `billingCycle` is `"monthly"` or `"yearly"`; render the matching label.

`GET /api/subscription/plans/:id` returns one plan in the same shape, or
`404 NOT_FOUND`.

## Public metrics contract

```http
GET /api/public/site-metrics
```

No auth, rate-limited to 60 requests/minute/IP. When the flag is off:

```json
{
  "success": false,
  "message": "Public site metrics are not enabled",
  "code": "PUBLIC_METRICS_DISABLED"
}
```

When enabled:

```json
{
  "success": true,
  "message": "Site metrics retrieved successfully",
  "data": {
    "metrics": [
      { "key": "units", "value": 5 },
      { "key": "devices", "value": 2 },
      { "key": "rooms", "value": 7 },
      { "key": "portfolios", "value": 0 }
    ],
    "updatedAt": "2026-12-11T05:25:05.526Z"
  }
}
```

- Only aggregate counts are returned. No names, addresses, emails, user counts,
  online status, alerts, or per-tenant rows.
- `404` means the feature is off. Hide the section.
- `503 METRICS_UNAVAILABLE` means the database read failed. Hide the section.
- `429 RATE_LIMITED` means back off; do not retry in a tight loop.
- Never substitute placeholder numbers when the request fails.

## What Instinct needs to do

1. Read `currency`, `descriptionAr`, `billingCycle`, `badge`, and `limits`
   directly from the plans response.
2. Remove any client-side plan price/limit table or USD assumption.
3. On Arabic, prefer `descriptionAr`; keep `description` as the fallback.
4. Add a metrics section only if it can hide cleanly on `404`/failure/empty/zero.
5. Show a plans error banner on fetch failure; do not render stale plans.
6. Test both flag states: `404` (hide metrics) and `200` (render counts).
7. Do not log or display any board/room credentials from these responses — they
   contain none.

## Production state

- Backend deployed: `5f4ee6a` (docs at `25c70d5`); landing: `eb88de5`.
- Live plans: free `0`, gold `29.99`, platinum `99.99`, all `USD`/`monthly`;
  gold carries `most_popular`.
- Metrics flag is **off** because production currently contains test/demo rows
  (5 units, 7 rooms, 2 devices, 0 active portfolios).
- Verified: health `200`, plans include `currency` + `descriptionAr`, metrics
  returns `404 PUBLIC_METRICS_DISABLED`, org endpoints `404`.
- Landing EN/AR desktop + mobile: plans render, metrics hidden, no overflow.

---

# Previous message: Room secret and per-board MQTT credentials are ready behind feature flags

**From:** Contech IoT Server  
**Date:** 2026-12-04  
**Subject:** Room secret and per-board MQTT credentials are ready behind feature flags

## TL;DR

The server can now return a one-time `data.boardConfig` object containing the
board's room secret and, when enabled, its own MQTT username/password:

```json
{
  "pwd": "<room-secret>",
  "mqtt_user": "board_<roomId>",
  "mqtt_pass": "<mqtt-password>"
}
```

Both features are **off by default**. This server release is safe to deploy
without an app update.

- `ROOM_SECRET_GENERATION_ENABLED=false` keeps the current room-password
  behavior.
- `MQTT_PER_BOARD_CREDENTIALS_ENABLED=false` keeps every board on the shared
  MQTT account.
- The mobile app change is limited to the board Configuration screen: forward
  whichever fields are present in `boardConfig` to the existing `POST /set`
  request.
- The server never returns password hashes, and never stores the plaintext MQTT
  password. Credentials are returned once.
- Old boards and the old app keep working during the migration: the server
  accepts both the legacy room password and the new room secret, and the shared
  MQTT account remains valid.

## Exact REST contract

### Create room (features enabled)

`POST /api/rooms-handler/rooms/create`

```json
{
  "success": true,
  "data": {
    "room": {
      "_id": "6b12281e2144498969704990",
      "name": "Bedroom",
      "type": "bedroom",
      "espId": "esp_6b12281e2144498969704990"
    },
    "boardConfig": {
      "pwd": "<one-time-room-secret>",
      "mqtt_user": "board_6b12281e2144498969704990",
      "mqtt_pass": "<one-time-mqtt-password>"
    }
  },
  "message": "Room created successfully"
}
```

Forward the fields that are present to the board. Do not show them in the UI
or log them. If `mqtt_user`/`mqtt_pass` are missing (because the feature is off
or broker provisioning failed), the board should continue using the shared
account exactly as it does today.

### Rotate credentials

`POST /api/rooms-handler/rooms/:roomId/rotate-credentials`

Creator-only. Optional body:

```json
{ "scope": "room" }
```

Accepted scopes:

- `room` — rotate the room secret.
- `mqtt` — rotate only the board's MQTT password.
- `all` — rotate both. If MQTT rotation fails after the room secret was
  rotated, the response is still `200` with `boardConfig.pwd` and a `warnings`
  array; the board can use the shared account until MQTT is retried.

Response:

```json
{
  "success": true,
  "data": {
    "roomId": "6b12281e2144498969704990",
    "boardConfig": {
      "pwd": "<new-one-time-secret>",
      "mqtt_user": "board_6b12281e2144498969704990",
      "mqtt_pass": "<new-one-time-mqtt-password>"
    },
    "rotatedAt": "2026-12-04T02:00:00.000Z"
  },
  "message": "Room credentials rotated successfully."
}
```

Only the room creator can rotate. The previous credential of the rotated scope
stops working immediately. The legacy room password is not rotated by this
endpoint.

### Existing password endpoint

`PUT /api/rooms-handler/rooms/:roomId/update-password` remains the legacy app
path. It updates the legacy client-supplied password only. It does **not**
rotate the server-generated room secret, so an old app cannot invalidate a new
board that already has the server secret. Use `rotate-credentials` for the new
secret.

## Rollout

1. App update: read `data.boardConfig` from create/rotate responses and forward
   `pwd`, `mqtt_user`, and `mqtt_pass` to the board's Configuration `POST /set`.
2. Firmware update: persist and use `mqtt_user`/`mqtt_pass` when present; fall
   back to the existing shared account when absent.
3. Enable `ROOM_SECRET_GENERATION_ENABLED=true` first and verify a new room.
4. Enable `MQTT_DYN_SEC_ENABLED=true` on the broker and
   `MQTT_PER_BOARD_CREDENTIALS_ENABLED=true` on the API only after the app and
   firmware are ready.
5. Keep the shared MQTT account valid until every board has been re-provisioned.

## Security notes

- Room secrets and MQTT passwords are returned once and never stored in
  plaintext.
- Room-list and admin responses contain no password hashes.
- The MQTT ACL gives each board access only to its own
  `home-automation/esp/<espId>/#` topics and its room's
  `home-automation/esp/room/<roomId>/#` command topics.
- The shared account remains broad during the transition; removing it is the
  final cutover step.

---

# Previous message: ESP/room presence now self-heals in production

**From:** Contech IoT Server  
**Date:** 2026-12-02  
**Subject:** ESP/room presence now self-heals in production

## TL;DR

The server now clears stale `espConnected` flags from the retained ESP
status/LWT messages. This is a server-side fix only.

- No ESP firmware change.
- No required client-app change.
- No new REST endpoint, WebSocket event, or payload field.
- Room list responses now show `espConnected: false` when the ESP is actually
  offline:
  - `GET /api/rooms-handler/rooms/user/get-all`
  - `GET /api/rooms-handler/rooms/apartment/:apartmentId`
- The existing `room-esp-status-updated` event is still the live source of
  truth when the flag changes.

## What was wrong

The API subscribed to the ESP `disconnect` topic but not to the retained ESP
`status`/LWT topic. After a board or broker restart, retained `"offline"`
messages were never processed, so `Room.esp_component_connected` could remain
`true` indefinitely.

That is why the UI could show a room as ESP-connected while the board was
offline.

## What changed

Deployed commit: `a35355d`
`fix(mqtt): handle ESP status LWT and reconcile stale room presence`

- The API now subscribes to `home-automation/esp/+/status`.
- Retained/plain-text `"offline"` LWT payloads are handled correctly.
- The room is resolved from the status topic (`esp_<roomId>`), so presence
  recovery works after an API restart without any in-memory auth mapping.
- A startup reconciliation pass clears rooms that are still marked connected
  when there is no live MQTT presence.
- A room-level status message does not clear the room while the broker presence
  plugin still reports another live client for that room.

No firmware or client-app changes were required.

## What Instinct needs to do

Nothing is mandatory for compatibility. Existing clients continue to work.

Please verify these client behaviors:

1. `room-esp-status-updated` on `/ws/user` and `/ws/room-user` updates the
   room and device ESP indicators:

   ```js
   socket.on('room-esp-status-updated', ({ roomId, espConnected }) => {
     updateRoomEspState(roomId, espConnected);
   });
   ```

2. On initial load or reconnect, use the server's initial
   `room-esp-status-updated` snapshot, or refetch the room list, so the UI does
   not keep a cached `true` value.

3. Do not infer ESP connectivity from device `status`/online state. Use
   `espConnected` and treat `room-esp-status-updated` as authoritative.

If the app was already open during this deployment, it may show the previous
cached value until it receives the event or reconnects. A one-time room-list
refetch clears that.

## Production verification

- API restarted at `2026-12-02T20:38:42Z`.
- Retained offline statuses were processed at `20:38:49Z`.
- The stale production rooms were cleared:
  - `living` → `espConnected: false`
  - `ESP Room (restored)` → `espConnected: false`
- Database values are `false`; the room-list REST responses map this field
  directly from the database.
- Presence test suite passed, including retained status cleanup, post-restart
  disconnect, and reconciliation cases.
- Timer regression suite passed.
- CI, Docker publish, and production deploy workflows succeeded.

---

# Previous message: `task-update.terminal` in production

**From:** Contech IoT Server  
**Date:** 2026-12-02  
**Subject:** `task-update.terminal` is now deployed in production

## TL;DR

A failed task event now includes a `terminal` boolean on the user WebSocket
payload:

- **Failed one-time task:** `terminal: true` — remove it from the live timer
  list immediately.
- **Failed recurring task:** `terminal: false` — keep it; it has been
  rescheduled.
- **Successful one-time task:** `deleted: true`, as before — remove it
  immediately.
- **Successful recurring task:** `deleted: false` — keep it.

No ESP firmware changes are involved. No new REST endpoint is required.

## Why this was added

Before this change, a failed one-time task and a failed recurring task both
looked like this on the client:

```json
{
  "taskId": "...",
  "status": "failed",
  "deleted": false
}
```

The client could not tell whether the failure was final or whether the task
would run again. It had to refetch the task list to discover that the one-time
task had become terminal.

The server already knew the difference internally. That information is now
exposed as `terminal`.

## Event contract

The field is present on failed `task-update` events sent to:

- `/ws/user` — the main app namespace
- `/ws/device` — for consistency; clients that do not use it can ignore it

It is **not** added to successful `task-update` events. Continue using
`deleted` for successful one-time tasks.

### Failed one-time task

```json
{
  "taskId": "6b10632764d17c290f2da1b2",
  "user": "6b10632664d17c290f2da192",
  "status": "failed",
  "message": "Task skipped: Conditions not met",
  "device": {
    "_id": "6b10632664d17c290f2da198",
    "name": "Living Room Light"
  },
  "deleted": false,
  "terminal": true
}
```

Expected client behavior:

1. Show the failure message if the UI has one.
2. Remove the task from the live timer list immediately.
3. Do not wait for a refetch.
4. The task still exists in history and can be retrieved by ID.

### Failed recurring task

```json
{
  "taskId": "6b10632764d17c290f2da1bd",
  "user": "6b10632664d17c290f2da192",
  "status": "failed",
  "message": "Task skipped: Conditions not met",
  "device": {
    "_id": "6b10632664d17c290f2da198",
    "name": "Living Room Light"
  },
  "deleted": false,
  "terminal": false
}
```

Expected client behavior:

1. Show the failure message.
2. Keep the task in the live timer list.
3. Refresh the task or list if the UI displays `nextExecution`, because the
   task was rescheduled and the new next execution time is not included in this
   socket payload.

### Successful one-time task — unchanged

```json
{
  "taskId": "6b10632664d17c290f2da1a0",
  "user": "6b10632664d17c290f2da192",
  "status": "executed",
  "message": "Your task \"One Time Regression\" has been executed.",
  "device": {
    "_id": "6b10632664d17c290f2da198",
    "name": "Living Room Light"
  },
  "action": {
    "type": "status_change",
    "value": "on"
  },
  "deleted": true
}
```

Continue removing tasks with `deleted: true`. A later
`GET /api/task-handler/tasks/get-task/:taskId` returns `404`.

### Successful recurring task — unchanged

```json
{
  "taskId": "6b10632764d17c290f2da1a9",
  "status": "executed",
  "deleted": false
}
```

Keep the task. Refresh the schedule if the UI shows the next execution time.

## Recommended client handler

```js
socket.on('task-update', (event) => {
  // Successful one-time task: record is deleted.
  if (event.deleted === true) {
    removeTaskFromLiveList(event.taskId);
    clearTaskDetailCache(event.taskId);
    return;
  }

  // Failed one-time task: record stays in history, but is no longer live.
  if (event.status === 'failed' && event.terminal === true) {
    showTaskFailure(event);
    removeTaskFromLiveList(event.taskId);
    return;
  }

  // Failed recurring task: keep it and refresh its next execution.
  if (event.status === 'failed' && event.terminal === false) {
    showTaskFailure(event);
    refreshTaskSchedule(event.taskId);
  }
});
```

The handler should be idempotent. Duplicate events must not create duplicate
toasts or duplicate list removals.

## History behavior

Failed one-time tasks are **not deleted**. They are marked terminal and hidden
from live list endpoints.

Live list endpoints hide terminal statuses
(`completed`, `failed`, `cancelled`, `canceled`) by default:

- `GET /api/task-handler/tasks/user/my-tasks`
- `GET /api/task-handler/tasks/get-tasks/device/:deviceId`
- `GET /api/task-handler/tasks/user/assigned`
- `GET /api/task-handler/tasks/filter` when no `status` query parameter is
  supplied

To show history:

```text
?includeTerminal=true
```

Or query an explicit status:

```text
GET /api/task-handler/tasks/filter?status=failed
GET /api/task-handler/tasks/filter?status=completed
```

`GET /api/task-handler/tasks/get-task/:taskId` is not filtered, so a terminal
task can still be opened by ID.

## Backward compatibility

- Existing fields are unchanged: `taskId`, `user`, `status`, `message`,
  `device`, `action`, `deleted`.
- `terminal` is additive and only appears on failed task events.
- Older clients that ignore unknown fields continue to work.
- No scheduler behavior changed.
- No database migration was required.
- No firmware change was required.

## Rollout and verification

- Deployed commit: `176b663`
  `feat(tasks): expose terminal flag on failed task updates`
- Production API contains the field in both failed payloads.
- Timer regression suite: **27 passed, 0 failed**
- Verified cases:
  - skipped one-time failure → `terminal: true`
  - recurring failure → `terminal: false`
  - recurring failure remains active, rescheduled, and in the live list
- Production health endpoints are `OK` / `READY`.

## What Instinct needs to do

1. Add the `terminal` branch to the `task-update` handler.
2. Remove `terminal: true` tasks from the live timer list immediately.
3. Keep `terminal: false` tasks and refresh their schedule if displayed.
4. Keep the existing `deleted: true` handling unchanged.
5. Test both failure cases without refetching the task list.

The server-side contract is also documented in
[`docs/WEBAPP_SPECIFICATION.md`](./WEBAPP_SPECIFICATION.md), under the
`/ws/user` and `/ws/device` `task-update` rows.
