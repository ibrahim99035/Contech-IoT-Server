<table width="100%" cellspacing="0" cellpadding="28" bgcolor="#0f766e">
<tr><td bgcolor="#0f766e">
<font color="#99f6e4"><p style="font-size:9pt; letter-spacing:1.5pt; margin:0 0 18pt;">INTERNAL HANDOFF &middot; MOBILE APP</p></font>
<font color="#ffffff"><h1 style="font-size:28pt; margin:0 0 8pt;">Room Secret &amp; Per-Board MQTT Credentials</h1></font>
<font color="#ccfbf1"><p style="font-size:13pt; margin:0 0 24pt;">ConTech mobile app implementation guide</p></font>
<font color="#ffffff"><p style="font-size:10pt; margin:0;">Audience: Instinct mobile app team<br>
Server release: 8a5de0a<br>
Document version: 1.0 &middot; 2026-12-04</p></font>
</td></tr>
</table>

<table width="100%" cellspacing="0" cellpadding="8">
<tr><th bgcolor="#ccfbf1" align="left">Document control</th><th bgcolor="#ccfbf1" align="left">Value</th></tr>
<tr><td><b>Purpose</b></td><td>Minimal app changes to receive and forward board credentials.</td></tr>
<tr><td><b>Audience</b></td><td>Mobile app developers working on the Instinct app.</td></tr>
<tr><td><b>Server commit</b></td><td><code>8a5de0a</code></td></tr>
<tr><td><b>Current server state</b></td><td>Deployed. All new feature flags are off.</td></tr>
<tr><td><b>Source of truth</b></td><td><code>docs/INSTINCT_MESSAGE.md</code> and the live API contract.</td></tr>
<tr><td><b>Secrets</b></td><td>This document contains placeholders only. Never put real credentials in a PDF, ticket, or chat.</td></tr>
</table>

<table width="100%" cellspacing="0" cellpadding="10" bgcolor="#fffbeb">
<tr><td bgcolor="#fffbeb"><b>Read this first.</b> The server can now return a one-time <code>data.boardConfig</code> object. The app must forward the fields that are present to the board's existing Configuration <code>POST /set</code> request. Do not enable the server feature flags until this app update is live and verified.</td></tr>
</table>

## 1. Executive summary

The server has two new security capabilities:

1. A server-generated room secret, returned as <code>boardConfig.pwd</code>.
2. Per-board MQTT credentials, returned as <code>boardConfig.mqtt_user</code> and <code>boardConfig.mqtt_pass</code>.

The app does **not** generate or validate these values. It receives them from the room create or rotate response and forwards them to the board.

The old app and old boards continue to work during the migration:

- The server accepts both the legacy room password and the new room secret.
- The shared MQTT account remains valid while per-board credentials are rolled out.
- If <code>boardConfig</code> is absent, the app keeps its current behavior.

<table width="100%" cellspacing="0" cellpadding="10" bgcolor="#f0fdf4">
<tr><td bgcolor="#f0fdf4"><b>The only required app change:</b> read <code>data.boardConfig</code> defensively and forward <code>pwd</code>, <code>mqtt_user</code>, and <code>mqtt_pass</code> to the existing board Configuration <code>POST /set</code> request. Do not change the endpoint or transport.</td></tr>
</table>

## 2. What changed and what did not

| Area | Change | App action |
|---|---|---|
| Create room | May return <code>data.boardConfig</code> | Forward present fields to the board |
| Rotate credentials | New creator-only endpoint | Call it only from an explicit rotate/provision action |
| Legacy password endpoint | Still exists; updates the legacy password only | Keep using it only for the old flow |
| Board authentication | Accepts legacy password or server secret | No app-side auth change |
| MQTT account | Board may receive its own username/password | Forward the values; board chooses the account |
| Room lists | No plaintext secrets or password hashes | No change |

### 2.1 The three credential fields

| Field | Meaning | Typical length | App action |
|---|---|---|---|
| <code>pwd</code> | Server-generated room secret used by the board auth payload | 32 characters | Forward to the board as <code>pwd</code> |
| <code>mqtt_user</code> | Per-board MQTT username | About 30 characters | Forward to the board as <code>mqtt_user</code> |
| <code>mqtt_pass</code> | Per-board MQTT password | 32 characters | Forward to the board as <code>mqtt_pass</code> |

The app must treat all three as opaque strings. Do not trim, transform, hash, or validate them beyond a non-empty string check.

## 3. API contract

### 3.1 Create room

<pre>POST /api/rooms-handler/rooms/create
Authorization: Bearer &lt;token&gt;
Content-Type: application/json

{
  "name": "Bedroom",
  "apartment": "&lt;apartmentId&gt;",
  "type": "bedroom",
  "roomPassword": "&lt;optional-legacy-password&gt;"
}</pre>

<p class="page-break">&nbsp;</p>

A successful response is <code>201</code>:

<pre>{
  "success": true,
  "data": {
    "room": {
      "_id": "&lt;roomId&gt;",
      "name": "Bedroom",
      "type": "bedroom",
      "espId": "esp_&lt;roomId&gt;"
    },
    "boardConfig": {
      "pwd": "&lt;room-secret&gt;",
      "mqtt_user": "board_&lt;roomId&gt;",
      "mqtt_pass": "&lt;mqtt-password&gt;"
    }
  },
  "message": "Room created successfully"
}</pre>

<table width="100%" cellspacing="0" cellpadding="10" bgcolor="#fffbeb">
<tr><td bgcolor="#fffbeb"><b>Important:</b> <code>boardConfig</code> is omitted when no credential is available. The <code>room</code> object is intentionally trimmed and may not contain every field the app used to receive. Do not depend on credential hashes or internal MQTT metadata.</td></tr>
</table>

### 3.2 Rotate credentials

<pre>POST /api/rooms-handler/rooms/&lt;roomId&gt;/rotate-credentials
Authorization: Bearer &lt;token&gt;
Content-Type: application/json

{
  "scope": "all"
}</pre>

Accepted scopes:

| Scope | Server flag required | Returns |
|---|---|---|
| <code>room</code> | <code>ROOM_SECRET_GENERATION_ENABLED=true</code> | <code>pwd</code> |
| <code>mqtt</code> | <code>MQTT_PER_BOARD_CREDENTIALS_ENABLED=true</code> | <code>mqtt_user</code>, <code>mqtt_pass</code> |
| <code>all</code> | Both flags | All three, or <code>pwd</code> plus warnings |

Only the room creator can rotate. A non-creator receives <code>403</code>. A disabled feature returns <code>503</code>.

A successful <code>all</code> rotation returns <code>200</code>:

<pre>{
  "success": true,
  "data": {
    "roomId": "&lt;roomId&gt;",
    "boardConfig": {
      "pwd": "&lt;new-room-secret&gt;",
      "mqtt_user": "board_&lt;roomId&gt;",
      "mqtt_pass": "&lt;new-mqtt-password&gt;"
    },
    "rotatedAt": "2026-12-04T05:00:00.000Z"
  },
  "message": "Room credentials rotated successfully."
}</pre>

<p class="page-break">&nbsp;</p>

If the room secret rotates but MQTT rotation fails, the server still returns <code>200</code> with the new room secret and a warnings array:

<pre>{
  "success": true,
  "data": {
    "roomId": "&lt;roomId&gt;",
    "boardConfig": {
      "pwd": "&lt;new-room-secret&gt;"
    },
    "rotatedAt": "2026-12-04T05:00:00.000Z",
    "warnings": [
      "Room secret rotated, but MQTT credentials could not be rotated. The board can use the shared account until retried."
    ]
  },
  "message": "Room secret rotated; MQTT credential rotation failed."
}</pre>

In that case the app must still forward <code>pwd</code> to the board. The board continues using the shared MQTT account until MQTT rotation is retried.

### 3.3 Legacy password endpoint

<pre>PUT /api/rooms-handler/rooms/&lt;roomId&gt;/update-password
{
  "newPassword": "&lt;legacy-password&gt;"
}</pre>

This endpoint updates the legacy client-supplied password only. It does **not** rotate the server-generated room secret. Do not use it for the new credential flow.

## 4. App implementation rules

### 4.1 Parse defensively

- Treat <code>data.boardConfig</code> as optional.
- Treat each field inside it as optional.
- Accept a response with no <code>boardConfig</code>, <code>pwd</code> only, MQTT fields only, or all three.
- Do not assume the create response always contains credentials.

### 4.2 Forward only what is present

Use the existing board Configuration <code>POST /set</code> request. Add only the keys that are present:

<pre>{
  "pwd": "&lt;room-secret&gt;",
  "mqtt_user": "board_&lt;roomId&gt;",
  "mqtt_pass": "&lt;mqtt-password&gt;"
}</pre>

<table width="100%" cellspacing="0" cellpadding="10" bgcolor="#fffbeb">
<tr><td bgcolor="#fffbeb"><b>Do not change the Configuration endpoint or transport.</b> Keep the existing request envelope and add these fields only. If the existing endpoint expects query parameters, form fields, or a wrapped object, preserve that shape.</td></tr>
</table>

### 4.3 Keep the response until the board acknowledges

The server returns plaintext credentials **once**. It stores only hashes and metadata.

- Keep the returned <code>boardConfig</code> in memory until the board Configuration request succeeds.
- If the app loses the response before the board receives it, call <code>rotate-credentials</code> again and forward the new values.
- Do not discard the response just because the HTTP call succeeded; the board still needs it.

### 4.4 Rotation is destructive for the rotated scope

- Rotating the room secret invalidates the previous room secret immediately.
- Rotating MQTT credentials invalidates the previous MQTT password immediately.
- Do not rotate on every app launch, background sync, or screen open.
- Use an explicit user action or a controlled first-time provisioning flow.

### 4.5 Existing rooms

Existing rooms created before the rollout have no per-board credentials. The server-side backfill marks them <code>pending_reconfiguration</code>; it does not deliver usable credentials to the app.

The app must call <code>rotate-credentials</code> for an existing room before it can configure that board with per-board credentials. The returned values are the only copy. Treat this as a provisioning step, not a background refresh.

## 5. UX flows

### 5.1 New room

1. User creates the room.
2. App receives <code>data.boardConfig</code>.
3. App opens or continues to the board Configuration screen.
4. App sends the present fields to <code>POST /set</code>.
5. Board acknowledges success.
6. App discards the plaintext values.

If the board is offline, keep the values only as long as the user is in the provisioning flow. If the flow is abandoned and the values are lost, rotate again before retrying.

### 5.2 Existing room

1. User opens the room's board settings.
2. App calls <code>rotate-credentials</code> with the appropriate scope.
3. App forwards the returned fields to <code>POST /set</code>.
4. Board reconnects and authenticates.
5. App shows success only after the board acknowledges.

### 5.3 Rotation action

- Make it explicit and creator-only.
- Warn the user that the old credentials stop working immediately.
- Disable the button while the request is in flight.
- If the app receives <code>502</code>, the previous credentials were left in place. Show a retry option; do not tell the user the board has new credentials.
- If the app receives <code>200</code> with warnings, forward <code>pwd</code> and tell the user the board is using the shared MQTT account until the next retry.

## 6. Error handling

| Response | Meaning | App behavior |
|---|---|---|
| <code>201</code> with <code>boardConfig</code> | Credentials available | Forward present fields |
| <code>201</code> without <code>boardConfig</code> | Flags off or no credentials | Keep current behavior |
| <code>200</code> with warnings | Room secret rotated; MQTT failed | Forward <code>pwd</code>; board uses shared MQTT |
| <code>502</code> | MQTT rotation failed; previous credentials kept | Show retry; do not forward partial values |
| <code>503</code> | Feature flag is off | Do not retry blindly; show "not enabled" if user requested it |
| <code>403</code> | Not the room creator | Hide or disable the action |
| <code>404</code> | Room not found | Refresh the room list |
| Network error | Unknown result | Refresh room state before retrying; rotation may have succeeded |

## 7. Compatibility and rollout

### 7.1 Old app, old board

The server accepts both credentials during the transition:

- A room with only a legacy password keeps working.
- A room with a legacy password and a server secret accepts either value.
- A room with only a server secret requires that secret.
- The shared MQTT account remains valid until the final cutover.

### 7.2 Passwordless rooms

A room can be created without a legacy password. If the room-secret flag is on, the server still generates a server secret.

The old app does not know how to forward that secret. Therefore:

- Existing passwordless rooms created before the flag is enabled remain passwordless and continue to work.
- Do not enable <code>ROOM_SECRET_GENERATION_ENABLED</code> until this app update is live.
- After the flag is enabled, an old app that creates a new passwordless room will not deliver the generated secret, and its board will fail room authentication.

### 7.3 Rollout order

1. Ship this app update.
2. Verify create and rotate on a test room.
3. Enable <code>ROOM_SECRET_GENERATION_ENABLED=true</code>.
4. Verify one new room and one existing room.
5. Enable per-board MQTT credentials and broker dynsec only after firmware is ready.

<table width="100%" cellspacing="0" cellpadding="10" bgcolor="#fef2f2">
<tr><td bgcolor="#fef2f2"><b>Do not enable the server flags early.</b> The app update is the gate for room-secret generation. The firmware update is the gate for per-board MQTT credentials.</td></tr>
</table>

## 8. Security requirements

- Never log <code>pwd</code>, <code>mqtt_pass</code>, or a full response body containing them.
- Do not send these values to analytics, crash reporting, remote logging, or support bundles.
- Do not display them in the UI except where the board provisioning flow requires them.
- Clear temporary variables and clipboard contents after forwarding.
- Do not store plaintext credentials in shared preferences, local databases, or screenshots.
- If the app must retry, keep the values only in memory for the active provisioning flow.

## 9. Test matrix

| Case | Expected |
|---|---|
| Create with <code>pwd</code>, <code>mqtt_user</code>, <code>mqtt_pass</code> | All three forwarded |
| Create with <code>pwd</code> only | Only <code>pwd</code> forwarded |
| Create with MQTT fields only | Only MQTT fields forwarded |
| Create with no <code>boardConfig</code> | Current flow, no error |
| Rotate <code>room</code> | New <code>pwd</code> forwarded |
| Rotate <code>mqtt</code> | New MQTT fields forwarded |
| Rotate <code>all</code> | All three forwarded |
| Rotate <code>all</code> with warnings | <code>pwd</code> forwarded; shared MQTT fallback |
| Rotate <code>all</code> returns <code>502</code> | No new credentials shown; retry offered |
| Non-creator rotates | <code>403</code> handled without exposing internals |
| Board Configuration fails | App shows failure; credentials not logged |
| App loses response before board ack | App calls rotate again and forwards the new values |
| Legacy password endpoint | Still works for old flow; does not rotate server secret |

## 10. Acceptance checklist

- [ ] App reads <code>data.boardConfig</code> defensively.
- [ ] App forwards <code>pwd</code>, <code>mqtt_user</code>, and <code>mqtt_pass</code> when present.
- [ ] App preserves the existing Configuration <code>POST /set</code> shape.
- [ ] App handles missing fields and partial rotation warnings.
- [ ] App never logs or analytics-reports plaintext credentials.
- [ ] App has an explicit, creator-only rotation/provisioning action.
- [ ] App handles <code>502</code> and <code>503</code> without corrupting the board configuration.
- [ ] App passes the test matrix above.
- [ ] App version is released before <code>ROOM_SECRET_GENERATION_ENABLED=true</code>.

## 11. References

- Server handoff: <code>docs/INSTINCT_MESSAGE.md</code>
- Server release: <code>8a5de0a</code>
- Board Configuration endpoint: existing <code>POST /set</code> flow
- API base: <code>/api/rooms-handler/rooms</code>

<p><b>Sign-off:</b> App lead ____________________ &nbsp;&nbsp; Date __________<br>
<b>Server contact:</b> ____________________ &nbsp;&nbsp; Date __________</p>
