<table width="100%" cellspacing="0" cellpadding="28" bgcolor="#0f766e">
<tr><td bgcolor="#0f766e">
<font color="#99f6e4"><p style="font-size:9pt; letter-spacing:1.5pt; margin:0 0 18pt;">INTERNAL HANDOFF &middot; ESP FIRMWARE</p></font>
<font color="#ffffff"><h1 style="font-size:28pt; margin:0 0 8pt;">Room Secret &amp; Per-Board MQTT Credentials</h1></font>
<font color="#ccfbf1"><p style="font-size:13pt; margin:0 0 24pt;">ConTech ESP firmware implementation guide</p></font>
<font color="#ffffff"><p style="font-size:10pt; margin:0;">Audience: ESP firmware team<br>
Server release: offline room ID release<br>
Document version: 1.1 &middot; 2026-12-22</p></font>
</td></tr>
</table>

<table width="100%" cellspacing="0" cellpadding="8">
<tr><th bgcolor="#ccfbf1" align="left">Document control</th><th bgcolor="#ccfbf1" align="left">Value</th></tr>
<tr><td><b>Purpose</b></td><td>Persist and use the offline room ID, room secret, and per-board MQTT credentials.</td></tr>
<tr><td><b>Audience</b></td><td>ESP8266/ESP32 firmware developers.</td></tr>
<tr><td><b>Server commit</b></td><td><code>8a5de0a</code></td></tr>
<tr><td><b>Current server state</b></td><td>Deployed. All new feature flags are off.</td></tr>
<tr><td><b>Source of truth</b></td><td><code>docs/INSTINCT_MESSAGE.md</code>, <code>docs/MQTT-Docs.md</code>, and the live MQTT contract.</td></tr>
<tr><td><b>Secrets</b></td><td>This document contains placeholders only. Never put real credentials in a PDF, ticket, or chat.</td></tr>
</table>

<table width="100%" cellspacing="0" cellpadding="10" bgcolor="#fffbeb">
<tr><td bgcolor="#fffbeb"><b>Read this first.</b> The board may receive four values from the app: <code>offline_id</code>, <code>pwd</code>, <code>mqtt_user</code>, and <code>mqtt_pass</code>. Persist <code>offline_id</code> when present and use it in offline mode; it is fixed for the room's lifetime and is not an authentication secret. Use the per-board MQTT credentials when present; otherwise keep using the shared MQTT account. The room authentication payload field name stays <code>roomPassword</code>.</td></tr>
</table>

## 1. Executive summary

The server now supports:

1. **Offline room ID** &mdash; returned as <code>offline_id</code>, used by the mobile app and board in offline mode.
2. **Room secret** &mdash; returned as <code>pwd</code>, used in the ESP auth payload.
3. **Per-board MQTT credentials** &mdash; returned as <code>mqtt_user</code> and <code>mqtt_pass</code>, used to connect to the broker.

The firmware must be forward-compatible:

- If <code>offline_id</code> is present, persist it and keep it across reconnects; if absent, keep the existing stored value.
- If per-board MQTT credentials are present and valid, connect with them.
- If they are absent, connect with the existing shared MQTT account.
- If the room secret is present, use it as <code>roomPassword</code> in the auth request.
- If it is absent, keep the existing password behavior.

<table width="100%" cellspacing="0" cellpadding="10" bgcolor="#f0fdf4">
<tr><td bgcolor="#f0fdf4"><b>The only required firmware change:</b> accept the four optional Configuration fields, persist them safely, use <code>offline_id</code> for offline mode, use per-board MQTT credentials when present, and send the room secret as <code>roomPassword</code> in the existing auth request.</td></tr>
</table>

## 2. Credential model

| Value from app | Meaning | Typical length | Firmware use |
|---|---|---|---|
| <code>offline_id</code> | Stable room identifier for offline mobile-to-board use | 32 characters | Persist in NVS and use in offline mode; never use for auth |
| <code>pwd</code> | Server-generated room secret | 32 characters | Send as <code>roomPassword</code> in the auth payload |
| <code>mqtt_user</code> | Per-board MQTT username | About 30 characters | MQTT client username |
| <code>mqtt_pass</code> | Per-board MQTT password | 32 characters | MQTT client password |
| Shared account | Existing migration fallback | Existing | Use only when per-board credentials are absent |

The values are opaque strings. Do not trim, hash, encode, or transform them. Validate only for presence, maximum length, and safe NVS storage.

<table width="100%" cellspacing="0" cellpadding="10" bgcolor="#fffbeb">
<tr><td bgcolor="#fffbeb"><b>Field name compatibility:</b> the server still reads <code>roomPassword</code> from the auth payload. Do not rename it to <code>pwd</code> on the wire. The app sends <code>pwd</code> to the board; the board sends it as <code>roomPassword</code> to the server.</td></tr>
</table>

## 3. Configuration input

The app forwards the fields to the existing board Configuration <code>POST /set</code> flow. The firmware should accept them as optional fields in the existing request shape:

<pre>{
  "offline_id": "&lt;offline-id&gt;",
  "pwd": "&lt;room-secret&gt;",
  "mqtt_user": "board_&lt;roomId&gt;",
  "mqtt_pass": "&lt;mqtt-password&gt;"
}</pre>

Rules:

- All four fields are optional.
- Apply only the fields that are present and non-empty.
- Do not erase an existing value because a field is absent from one request.
- Do not accept unknown fields as credentials.
- <code>offline_id</code> is stable and not rotated. If the app omits it, keep the stored value. The app may re-fetch it from the server and resend it at any time.
- Return a clear success/failure result to the app.

### 3.1 Suggested NVS layout

Use the firmware's existing naming conventions. The following is a safe starting point:

| Value | Suggested key | Minimum buffer | Recommended buffer |
|---|---|---|---|
| Offline room ID | <code>offline_id</code> | 33 bytes (32 chars + NUL) | 40 bytes |
| Room secret | <code>room_secret</code> | 33 bytes (32 chars + NUL) | 40 bytes |
| MQTT username | <code>mqtt_user</code> | 31 bytes (30 chars + NUL) | 40 bytes |
| MQTT password | <code>mqtt_pass</code> | 33 bytes (32 chars + NUL) | 40 bytes |

Confirm the actual NVS partition and key names against the current firmware. Do not reduce an existing buffer without checking every use.

### 3.2 Write before reconnect

1. Validate the incoming values.
2. Write all present values to NVS, including <code>offline_id</code>.
3. Commit the NVS write.
4. Reconnect MQTT with the new credentials (if credentials changed).
5. Authenticate the room with the new secret (if the secret changed).
6. Report success to the app.

<table width="100%" cellspacing="0" cellpadding="10" bgcolor="#fef2f2">
<tr><td bgcolor="#fef2f2"><b>Rotation invalidates the old MQTT password immediately.</b> Do not wait minutes before reconnecting. Persist the new values and reconnect promptly. If the board cannot connect with the new per-board credentials, fall back to the shared account only if it is still configured, and report the failure.</td></tr>
</table>

## 4. MQTT connection behavior

### 4.1 Account selection

<pre>if mqtt_user and mqtt_pass are present:
    connect with mqtt_user / mqtt_pass
else:
    connect with the shared account</pre>

- Do not use the shared account when per-board credentials are present.
- Do not silently mix usernames and passwords from different sources.
- If only one of <code>mqtt_user</code> / <code>mqtt_pass</code> is present, treat the pair as invalid and report a configuration error.

### 4.2 Reconnect rules

- Reconnect after a successful configuration write.
- Use bounded exponential backoff on connection failures.
- Do not spin in a tight reconnect loop.
- If per-board authentication fails, report the failure and keep the board in a diagnosable state.
- A fallback to the shared account is a migration aid, not a permanent silent downgrade.

### 4.3 Presence and Last Will

Keep the existing presence behavior:

- Use a non-zero MQTT keepalive, for example 30 seconds.
- Publish retained <code>online</code> / <code>offline</code> on <code>home-automation/esp/&lt;espId&gt;/status</code> if already implemented.
- Configure the existing Last Will topic <code>home-automation/esp/&lt;espId&gt;/disconnect</code> if already implemented.
- The broker presence plugin also detects disconnects; no firmware change is required for that.

## 5. ESP authentication flow

### 5.1 Request

Publish to:

<pre>home-automation/esp/&lt;espId&gt;/auth</pre>

Payload:

<pre>{
  "roomId": "&lt;roomId&gt;",
  "roomPassword": "&lt;room-secret&gt;"
}</pre>

Use QoS 1, matching the existing auth response behavior.

- <code>espId</code> is the board's assigned MQTT topic identity.
- The server accepts the persisted room <code>esp_id</code> or the legacy <code>esp_&lt;roomId&gt;</code> alias.
- Do not assume every existing room uses <code>esp_&lt;roomId&gt;</code>; older rooms may have a random <code>esp_id</code>.
- Send the stored room secret as <code>roomPassword</code>.

### 5.2 Success response

<pre>{
  "success": true,
  "roomId": "&lt;roomId&gt;",
  "roomName": "Bedroom",
  "availableDevices": [
    { "order": 1, "deviceId": "&lt;deviceId&gt;", "deviceName": "Main Light", "currentState": "off" }
  ]
}</pre>

On success:

- Keep the authenticated room mapping.
- Subscribe to the room command topics.
- Report the device list to the app if the existing flow requires it.

### 5.3 Failure response

The current server returns an <code>error</code> string on failure. Tolerate <code>message</code> as well if the firmware already supports it.

<pre>{
  "success": false,
  "error": "Invalid room password"
}</pre>

Expected failures:

| Error | Meaning | Firmware behavior |
|---|---|---|
| <code>Room ID is required</code> | Auth payload missing <code>roomId</code> | Fix payload; report config error |
| <code>Room not found</code> | Room no longer exists | Do not retry indefinitely; report to app |
| <code>Room password required</code> | Room has a secret but none was sent | Persist/retrieve the room secret |
| <code>Invalid room password</code> | Stored secret is wrong or stale | Report failure; request new credentials |
| <code>ESP ID does not belong to this room</code> | Topic <code>espId</code> does not match the room | Verify the assigned ESP ID/topic |
| <code>Server error during authentication</code> | Server-side failure | Retry with backoff |

<p class="page-break">&nbsp;</p>

## 6. Topic and ACL matrix

When per-board credentials are enabled, the board role allows only its own topics and its room command topics.

| Topic | Direction | Permission |
|---|---|---|
| <code>home-automation/esp/&lt;espId&gt;/#</code> | Publish, receive, subscribe | Allowed |
| <code>home-automation/esp/room/&lt;roomId&gt;/#</code> | Receive, subscribe | Allowed |
| <code>home-automation/&lt;deviceId&gt;/state</code> | Publish | **Not currently allowed** |
| Other rooms' topics | Any | Denied |

The board role covers both the persisted <code>esp_id</code> and the legacy <code>esp_&lt;roomId&gt;</code> alias.

<table width="100%" cellspacing="0" cellpadding="10" bgcolor="#fef2f2">
<tr><td bgcolor="#fef2f2"><b>Open item before dynsec canary:</b> confirm whether the board publishes directly to <code>home-automation/&lt;deviceId&gt;/state</code>. The current per-board ACL does not include that topic. If the firmware uses it, the server ACL must be extended before enabling per-board credentials.</td></tr>
</table>

### 6.1 Room command topics

The board may subscribe to:

- <code>home-automation/esp/room/&lt;roomId&gt;/state-update</code>
- <code>home-automation/esp/room/&lt;roomId&gt;/bulk-update</code>
- <code>home-automation/esp/room/&lt;roomId&gt;/task-update</code>

Payloads and behavior are unchanged from the existing firmware.

### 6.2 Own ESP topics

The board may publish/subscribe to its own topic subtree:

- <code>home-automation/esp/&lt;espId&gt;/auth</code>
- <code>home-automation/esp/&lt;espId&gt;/auth/response</code>
- <code>home-automation/esp/&lt;espId&gt;/compact-state</code>
- <code>home-automation/esp/&lt;espId&gt;/compact-state/response</code>
- <code>home-automation/esp/&lt;espId&gt;/status</code>
- <code>home-automation/esp/&lt;espId&gt;/disconnect</code>

## 7. Provisioning sequence

### 7.1 Fresh board

1. App sends <code>offline_id</code>, <code>pwd</code>, <code>mqtt_user</code>, <code>mqtt_pass</code>.
2. Firmware validates and writes NVS.
3. Firmware reconnects MQTT with per-board credentials.
4. Firmware publishes the auth request with the room secret.
5. Firmware subscribes to room command topics.
6. Firmware reports success.

### 7.2 Existing board

1. App calls rotate for the existing room, or fetches <code>offlineId</code> if only the offline ID is missing.
2. App sends the returned values, including <code>offline_id</code>.
3. Firmware writes NVS and reconnects.
4. Firmware re-authenticates the room.
5. Firmware reports success.

### 7.3 Failure handling

- If NVS write fails, do not reconnect with untracked credentials.
- If MQTT connect fails, keep the board diagnosable and retry with backoff.
- If room auth fails, do not mark the board as provisioned.
- If the app loses a one-time credential response, it must rotate again; the firmware cannot recover a lost plaintext secret.
- If the app loses <code>offlineId</code>, it re-fetches it from the server and resends <code>offline_id</code>; no credential rotation is required.

## 8. Security requirements

- <code>offline_id</code> is not an authentication secret. Do not use it to authenticate the board or replace <code>pwd</code>.
- Only accept <code>offline_id</code> through the existing authorized Configuration <code>POST /set</code> flow.
- Never log <code>pwd</code>, <code>mqtt_pass</code>, or the full configuration payload.
- Mask credentials in serial output and diagnostics.
- Clear temporary buffers after use.
- Use NVS encryption if the target board supports it.
- Do not include credentials in crash dumps, telemetry, or support bundles.
- Do not reuse the shared account when per-board credentials are present.
- Do not expose credentials through the board's local web UI or configuration portal.

## 9. Test matrix

| Case | Expected |
|---|---|
| Fresh board with all four fields | Stores offline ID; connects with per-board MQTT; auth succeeds |
| Fresh board with no MQTT fields | Connects with shared account |
| Board with only <code>pwd</code> | Uses shared MQTT; auth uses room secret |
| Board with only <code>offline_id</code> | Stores offline ID; keeps existing MQTT/auth behavior |
| Board receives no <code>offline_id</code> | Keeps existing stored offline ID |
| Board receives a new <code>offline_id</code> | Persists and uses the new value |
| Rotation room secret only | Board reconnects and auths with new secret; offline ID unchanged |
| Rotation MQTT only | Board reconnects with new MQTT password; offline ID unchanged |
| Rotation all | Board reconnects with both new values; offline ID unchanged |
| App loses offline ID | App re-fetches and resends <code>offline_id</code>; no rotation |
| Wrong room secret | Auth fails with <code>Invalid room password</code> |
| Wrong MQTT password | MQTT connect fails; no silent success |
| Partial <code>all</code> rotation | Board gets <code>pwd</code>; uses shared MQTT fallback |
| Power loss during NVS write | No partial credential pair; board remains recoverable |
| Board tries another room's topic | Broker denies access |
| Board receives room command topics | Commands are delivered |
| Board publishes own status/LWT | Topics are accepted |
| Direct <code>home-automation/&lt;deviceId&gt;/state</code> publish | Confirm whether used; ACL currently does not allow it |

<p class="page-break">&nbsp;</p>

## 10. Acceptance checklist

- [ ] Firmware accepts <code>offline_id</code>, <code>pwd</code>, <code>mqtt_user</code>, and <code>mqtt_pass</code> as optional fields.
- [ ] Firmware persists the values in NVS with safe buffer sizes.
- [ ] Firmware uses <code>offline_id</code> in offline mode and keeps it when omitted.
- [ ] Firmware uses per-board MQTT credentials when present.
- [ ] Firmware falls back to the shared account when absent.
- [ ] Firmware sends the room secret as <code>roomPassword</code>.
- [ ] Firmware handles rotation and reconnects promptly.
- [ ] Firmware never logs plaintext credentials.
- [ ] Firmware passes the test matrix above.
- [ ] Firmware confirms the direct device-state publish topic before dynsec canary.
- [ ] Firmware version is released before <code>MQTT_PER_BOARD_CREDENTIALS_ENABLED=true</code>.

## 11. References

- Server handoff: <code>docs/INSTINCT_MESSAGE.md</code>
- MQTT topic reference: <code>docs/MQTT-Docs.md</code>
- Server release: <code>8a5de0a</code>
- Board configuration: existing <code>POST /set</code> flow
- Broker: Mosquitto dynamic security, enabled only when <code>MQTT_DYN_SEC_ENABLED=true</code>

<table width="100%" cellspacing="0" cellpadding="10" bgcolor="#f0fdf4">
<tr><td bgcolor="#f0fdf4"><b>Sign-off:</b> Firmware lead ____________________ &nbsp;&nbsp; Date __________<br><br><b>Server contact:</b> ____________________ &nbsp;&nbsp; Date __________</td></tr>
</table>
