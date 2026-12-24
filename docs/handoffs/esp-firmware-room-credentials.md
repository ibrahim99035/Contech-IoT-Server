# ConTech ESP Firmware Handoff — Room Credentials and Local Key

**Audience:** ESP8266/ESP32 firmware developers  
**Server source of truth:** `docs/LOCAL_KEY_BACKUP.md`, `docs/INSTINCT_MESSAGE.md`, `docs/MQTT-Docs.md`  
**Document version:** 2.0 · 2026-12-24

> **Read this first.** The old `offline_id` contract is removed. Firmware must
> not expect `offline_id` in configuration payloads. Room authentication still
> uses the field name `roomPassword` on the wire.

## 1. Credential model

| Value | Source | Format | Firmware use |
|---|---|---|---|
| Room secret | App configuration `pwd` | 32 characters | Send as `roomPassword` in the ESP auth payload |
| MQTT username | App configuration `mqtt_user` | Board-specific string | Per-board MQTT connection |
| MQTT password | App configuration `mqtt_pass` | 32 characters | Per-board MQTT connection |
| Shared MQTT account | Existing firmware configuration | Existing | Fallback only when per-board credentials are absent |
| Local key | Server `GET /api/rooms-handler/rooms/:roomId/local-key` | 64 lowercase hex (`lk`) | App-side encrypted backup value; not part of the legacy board config payload |

Treat all values as opaque strings. Do not trim, hash, encode, or transform
them. Persist only the values the firmware needs for board authentication and
MQTT.

## 2. Board configuration input

The existing Configuration `POST /set` flow remains unchanged. Accept the
optional room credential fields:

```json
{
  "pwd": "<room-secret>",
  "mqtt_user": "board_<roomId>",
  "mqtt_pass": "<mqtt-password>"
}
```

Rules:

- Apply only present, non-empty fields.
- Do not erase an existing stored value because a field is absent.
- Do not accept `offline_id`; the server retired that contract.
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
Existing topics, presence/LWT behavior, and ACL rules are unchanged. Room
re-pairing clears the server-side local key and binds future keys to the new
board identity; firmware should not store or transmit a local key unless a
future app flow explicitly sends one for its own use.

## 5. Security requirements

- Never log `pwd`, `mqtt_pass`, or `roomPassword`.
- Never place secrets in query strings or telemetry topics.
- Use NVS encryption where available and avoid exposing credentials in debug
  output or crash dumps.
- Keep room credentials out of configuration responses sent back to the app.

## 6. Test matrix

| Scenario | Expected firmware behavior |
|---|---|
| Configuration with `pwd`, `mqtt_user`, `mqtt_pass` | Persist all; reconnect MQTT; auth with new `roomPassword` |
| Configuration with only `pwd` | Persist room secret; keep existing MQTT credentials |
| Configuration with only MQTT pair | Persist pair; reconnect MQTT; keep existing room secret |
| Configuration omits a field | Keep the previously stored value |
| Configuration includes `offline_id` | Ignore; retired contract |
| Rotation invalidates old MQTT password | Reconnect with new pair immediately |
| Invalid single-sided MQTT pair | Report configuration error; do not partially apply |

## 7. Acceptance checklist

- [ ] Firmware no longer reads or stores `offline_id`.
- [ ] Firmware persists present `pwd`, `mqtt_user`, and `mqtt_pass` safely.
- [ ] Firmware reconnects promptly after MQTT rotation.
- [ ] Firmware sends room secret as `roomPassword` in the auth payload.
- [ ] No credential values appear in logs or outbound diagnostics.
