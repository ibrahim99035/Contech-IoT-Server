# ConTech ESP Firmware Handoff — Room Credentials and Local Key

**Audience:** ESP8266/ESP32 firmware developers  
**Server source of truth:** `docs/LOCAL_KEY_BACKUP.md`, `docs/INSTINCT_MESSAGE.md`, `docs/MQTT-Docs.md`  
**Document version:** 2.1 · 2026-12-24

> **Read this first.** Room authentication uses the field name
> `roomPassword` on the wire. The mobile app delivers `lk` to the board through
> the local board configuration flow. Do not expect `lk` on MQTT or in the
> server's room creation/rotation payloads.

## 1. Credential model

| Value | Source | Format | Firmware use |
|---|---|---|---|
| Room secret | App configuration `pwd` | 32 characters | Send as `roomPassword` in the ESP auth payload |
| MQTT username | App configuration `mqtt_user` | Board-specific string | Per-board MQTT connection |
| MQTT password | App configuration `mqtt_pass` | 32 characters | Per-board MQTT connection |
| Shared MQTT account | Existing firmware configuration | Existing | Fallback only when per-board credentials are absent |
| Local key | App configuration `lk` (from the local-key endpoints) | 64 lowercase hex | Store securely in NVS for local control; never publish or echo |

Treat the room secret, MQTT password, and local key as opaque secret strings.
Validate `lk` only for the documented 64 lowercase hex format; do not trim,
hash, encode, or otherwise transform valid values. Persist only the values the
firmware needs for board authentication, MQTT, and local control.

## 2. Board configuration input

The existing Configuration `POST /set` flow remains unchanged and accepts the
optional room credential fields, now including `lk`:

```json
{
  "pwd": "<room-secret>",
  "mqtt_user": "board_<roomId>",
  "mqtt_pass": "<mqtt-password>",
  "lk": "<64 lowercase hex>"
}
```

Rules:

- Apply only present, non-empty fields.
- Do not erase an existing stored value because a field is absent.
- If `lk` is present, require exactly 64 lowercase hexadecimal characters;
  reject the whole configuration request without partially applying if invalid.
- Persist `lk` in NVS with the other secret configuration and commit the write
  before acknowledging the request. A new valid `lk` replaces the previous one.
- Never include stored `lk` in configuration read responses, status messages,
  MQTT payloads, logs, or diagnostics.
- If per-board MQTT credentials are present, use them. If absent, keep the
  shared-account fallback.
- Write changed values to NVS and commit before reconnecting.
- If the room secret is present, send it as `roomPassword` in the existing auth
  request.

## 3. MQTT connection behavior

- Use `mqtt_user` / `mqtt_pass` when both are present and non-empty.
- If only one is present, reject the pair as invalid and report an error.
- Reconnect promptly after a credential rotation; the old MQTT password is
  invalidated immediately.
- If the new per-board connection fails, fall back to the shared account only
  if it is still configured, and report the failure.

## 4. Authentication and topics

The board continues to authenticate with the room secret as `roomPassword`.
Existing topics, presence/LWT behavior, and ACL rules are unchanged, except
that a room with a custom persisted board ID only grants MQTT ACLs for that
persisted board ID. The legacy `esp_<roomId>` alias is reserved for rooms that
have no custom persisted board ID.

Room re-pairing clears the server-side local key and binds future keys to the
new board identity. The app obtains/saves a new key and sends it to the new
board through configuration `POST /set`; the firmware must not expect the
server to push `lk` over MQTT.

## 5. Security requirements

- Never log `pwd`, `mqtt_pass`, `roomPassword`, or `lk`.
- Never place secrets in query strings, telemetry topics, or configuration responses.
- Use NVS encryption where available and avoid exposing credentials in debug
  output or crash dumps.
- Keep stored credentials out of configuration responses sent back to the app.

## 6. Test matrix

| Scenario | Expected firmware behavior |
|---|---|
| Configuration with `pwd`, `mqtt_user`, `mqtt_pass`, `lk` | Persist all; reconnect MQTT; store key; auth with new `roomPassword` |
| Configuration with only `pwd` | Persist room secret; keep existing MQTT credentials and `lk` |
| Configuration with only MQTT pair | Persist pair; reconnect MQTT; keep existing room secret and `lk` |
| Configuration with only `lk` | Replace stored local key only |
| Configuration omits a field | Keep the previously stored value |
| Invalid `lk` (wrong length/characters) | Reject request without partially applying configuration |
| Rotation invalidates old MQTT password | Reconnect with new pair immediately |
| Invalid single-sided MQTT pair | Report configuration error; do not partially apply |

## 7. Acceptance checklist

- [ ] Firmware persists present `pwd`, `mqtt_user`, `mqtt_pass`, and `lk` safely.
- [ ] Firmware validates `lk` and never erases it when the field is omitted.
- [ ] Firmware reconnects promptly after MQTT rotation.
- [ ] Firmware sends room secret as `roomPassword` in the auth payload.
- [ ] No credential values, including `lk`, appear in logs, outbound diagnostics, or config read responses.
