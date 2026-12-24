# ConTech Mobile App Handoff — Room Credentials and Local Key

**Audience:** Instinct mobile app team  
**Source of truth:** `docs/LOCAL_KEY_BACKUP.md`, `docs/INSTINCT_MESSAGE.md`  
**Version:** 2.0 · 2026-12-24

> Local key material is available only from the dedicated local-key endpoints,
> never from room lists, create, rotate, or WebSocket payloads.

## 1. Local-key contract

| Value | Where | Rules |
|---|---|---|
| `lk` | `GET /api/rooms-handler/rooms/:roomId/local-key` | 64 lowercase hex; secret; never log or put in a URL |
| `device_id` | Same GET response | Board bound to the stored key |
| `version` | Same GET response and PUT response | Monotonic version for optimistic writes |
| `pwd` | `boardConfig.pwd` on create/rotate | One-time room secret; forward to board |
| `mqtt_user` / `mqtt_pass` | `boardConfig` on create/rotate | One-time per-board MQTT credentials |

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

Requires `CREDENTIAL_ROTATE`. `device_id` must belong to the room. A version
mismatch returns `409 LOCAL_KEY_VERSION_CONFLICT` with `currentVersion`; reload
and retry without overwriting. Success returns `{ roomId, device_id, version }`
and never returns `lk`.

### Retrieve the local key

```http
GET /api/rooms-handler/rooms/:roomId/local-key
Authorization: Bearer <token>
```

Requires `CREDENTIAL_ROTATE` (room owner/manager or platform admin). Success returns:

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

## 2. Errors, credentials, and cleanup

| Status | Meaning | App behavior |
|---|---|---|
| `400` | Invalid room ID, `lk`, `device_id`, or `expectedVersion` | Fix request; do not retry unchanged |
| `401` | Missing/expired token | Refresh authentication |
| `403` | Caller lacks required permission | Hide or disable the action |
| `404` | Room inaccessible or no stored key | Refresh room state |
| `409` | Version conflict or board mismatch | Reload state; do not overwrite blind |
| `429` | Local-key rate limit | Back off and retry later |
| `503` | Local-key feature disabled/unconfigured/key unavailable | Treat as unavailable |

Room field names remain `espId` / `esp_id`; board authentication still sends
the room secret as `roomPassword` on the wire. Rotating the room secret or MQTT
password does not alter the local key. Re-pairing a room to a different board
clears the local key and increments its version.

## 3. Acceptance checklist

- [ ] App reads `lk` only from `GET /local-key`, never from room lists or sockets.
- [ ] App treats `403` as permission denied and never caches/retries the key from an unauthorized response.
- [ ] Authorized callers rotate a disclosed key by saving a new `lk` with the current `expectedVersion`.
- [ ] App uses `expectedVersion` and handles `409` without blind overwrite.
- [ ] App never logs `lk`, `pwd`, or `mqtt_pass`, and never puts secrets in URLs.
- [ ] App forwards one-time `pwd`, `mqtt_user`, `mqtt_pass` only when present.
