# ConTech Mobile App Handoff — Room Credentials and Local Key

**Audience:** Instinct mobile app team  
**Source of truth:** `docs/LOCAL_KEY_BACKUP.md`, `docs/INSTINCT_MESSAGE.md`  
**Version:** 2.1 · 2026-12-24

> Local key material is available only from the dedicated local-key endpoints,
> never from room lists, create, rotate, or WebSocket payloads. The app is
> responsible for delivering `lk` to the board through the local board
> configuration flow.

## 1. Local-key contract

| Value | Where | Rules |
|---|---|---|
| `lk` | `GET /api/rooms-handler/rooms/:roomId/local-key` | 64 lowercase hex; secret; never log or put in a URL |
| `device_id` | Same GET response | Board bound to the stored key |
| `version` | Same GET response and PUT response | Monotonic version for optimistic writes |
| `pwd` | `boardConfig.pwd` on create/rotate | One-time room secret; forward to board |
| `mqtt_user` / `mqtt_pass` | `boardConfig` on create/rotate | One-time per-board MQTT credentials |
| `lk` to board | Board configuration `POST /set` | App sends `lk` after a successful PUT/GET; firmware stores it in NVS |

### Save or rotate the local key

```http
PUT /api/rooms-handler/rooms/:roomId/local-key
Authorization: Bearer <token>
```

```json
{
  "device_id": "esp_<roomId>",
  "lk": "<64 lowercase hex>",
  "expectedVersion": 0
}
```

Requires `CREDENTIAL_ROTATE`. `device_id` must belong to the room. Use
`expectedVersion: 0` to create when the room has no stored key, including after
re-pairing cleared it. To replace an existing key, send the current `version`;
a mismatch returns `409 LOCAL_KEY_VERSION_CONFLICT` with `currentVersion`.
Reload and retry without overwriting. Success returns `{ roomId, device_id,
version }` and never returns `lk`.

### Retrieve the local key

```http
GET /api/rooms-handler/rooms/:roomId/local-key
Authorization: Bearer <token>
```

Requires `DEVICE_CONTROL`: residents, operators, owners, managers, and platform
admins with room access can read; viewers without device-control permission
receive `403`. Success returns:

```json
{
  "success": true,
  "data": {
    "roomId": "<roomId>",
    "device_id": "esp_<roomId>",
    "lk": "<64 lowercase hex>",
    "version": 1
  }
}
```

Responses use `Cache-Control: no-store` and `Pragma: no-cache`. Store `lk` only
in secure app storage; never log it.

### Deliver the local key to the board

After the server accepts `lk` with `PUT` (or after reading it with `GET`), send
it to the board through the local board configuration endpoint documented in
`esp-firmware-room-credentials.md`:

```json
{
  "lk": "<64 lowercase hex>"
}
```

- Send `lk` alongside the board's `pwd`, `mqtt_user`, and `mqtt_pass` values
  when provisioning or rotating a board.
- Do not send `lk` over MQTT, WebSocket, query strings, logs, or telemetry.
- Treat board provisioning as incomplete until the board acknowledges the
  configuration write. Retry the board configuration if the write fails.
- Re-pairing the room to another board clears the server-side key. Generate and
  save a new `lk` (or retrieve the current one), then send it to the new board.

## 2. Errors, credentials, and cleanup

| Status | Meaning | App behavior |
|---|---|---|
| `400` | Invalid room ID, `lk`, `device_id`, or `expectedVersion` | Fix request; do not retry unchanged |
| `401` | Missing/expired token | Refresh authentication |
| `403` | Caller lacks the permission for that operation | For GET: caller lacks device control (for example a viewer); for PUT: caller lacks `CREDENTIAL_ROTATE` |
| `404` | Room inaccessible or no stored key | Refresh room state; `expectedVersion: 0` creates a key when none is stored |
| `409` | Version conflict or board mismatch | Reload state; do not overwrite blind |
| `429` | Local-key rate limit | Back off and retry later |
| `503` | Local-key feature disabled/unconfigured/key unavailable | Treat as unavailable; retry later |

Residents keep local control because `GET` is tied to `DEVICE_CONTROL`; do not
hide the local-control action for residents just because writes require a
higher permission.

Room field names remain `espId` / `esp_id`; board authentication still sends
the room secret as `roomPassword` on the wire. Rotating the room secret or MQTT
password does not alter the local key. Re-pairing a room to a different board
clears the local key and increments its version; the next successful create
with `expectedVersion: 0` gets the next version.

## 3. Acceptance checklist

- [ ] App reads `lk` only from `GET /local-key`, never from room lists or sockets.
- [ ] Residents with device control can retrieve `lk`; viewers and callers without permission receive `403`.
- [ ] App delivers `lk` to the board through board configuration `POST /set` and retries until acknowledged.
- [ ] Authorized callers rotate a disclosed key by saving a new `lk` with the current `expectedVersion`; absent keys use `0`.
- [ ] App uses `expectedVersion` and handles `409` without blind overwrite.
- [ ] App never logs `lk`, `pwd`, `mqtt_user`, or `mqtt_pass`, and never puts secrets in URLs or MQTT payloads.
- [ ] App forwards one-time `pwd`, `mqtt_user`, and `mqtt_pass` only when present.
