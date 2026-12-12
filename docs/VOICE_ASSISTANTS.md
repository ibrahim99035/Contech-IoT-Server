# Voice assistants — Google Home and Alexa

Status: implementation complete behind disabled feature flags. Nothing is
enabled in production yet.

v1 controls **lights and switches only**: on/off, brightness, and color where
the hardware reports the capability. Climate, locks, security, scenes, and
Apple Home/Siri are deliberately out of scope (see [Deferred](#deferred-to-v2)).

Both assistants share one authorization and command path
(`VoiceControlService`), so a linked assistant can do exactly what the signed-in
user can do in the app — no more.

---

## Feature flags

| Flag | Default | Effect when `false` |
|---|---|---|
| `VOICE_GOOGLE_ENABLED` | `false` | Google fulfillment returns `404 VOICE_GOOGLE_DISABLED`; Google needs a configured client to link |
| `VOICE_ALEXA_ENABLED` | `false` | Alexa skill endpoint returns `404 VOICE_ALEXA_DISABLED`; Alexa needs a configured client to link |

Voice routes are additive. Old apps, firmware, rooms and devices keep working
with both flags off.

Credentials and TTLs are documented in [`.env.example`](../.env.example). The
linking endpoints only become usable when the platform flag is `true` **and**
its client ID, client secret and redirect URIs are set. Otherwise the authorize
request answers `404 invalid_client`.

---

## Account linking

OAuth 2.0 authorization-code flow, server-rendered login/consent page in English
and Arabic (RTL):

| Endpoint | Purpose |
|---|---|
| `GET /api/voice/oauth/authorize` | Validate `client_id`, exact `redirect_uri`, `response_type=code`, then render the login/consent form |
| `POST /api/voice/oauth/authorize` | Check email/password, consume the pending request, redirect back with `code` and the original `state` |
| `POST /api/voice/oauth/token` | Exchange `authorization_code`, or rotate a `refresh_token` |
| `POST /api/voice/oauth/revoke` | Revoke the link that owns an access or refresh token |

Rules enforced by the implementation:

- `redirect_uri` must match one of the configured URIs **exactly**. There is no
  prefix or wildcard matching.
- The consent form is bound to a random single-use `requestId` plus the client,
  redirect URI and `state`; the form cannot be retargeted.
- Authorization codes are single-use, hashed at rest, and expire after
  `VOICE_AUTH_CODE_TTL_SECONDS` (default 300).
- Access and refresh tokens are opaque random strings. Only HMAC-SHA256 hashes
  are stored, so a database read cannot be replayed.
- Refreshing rotates both tokens; the previous pair stops working immediately.
- Re-linking replaces the active row for that user/platform, invalidating old
  tokens.
- `state` is returned unchanged and capped at 512 characters.
- Linking endpoints are rate-limited. Passwords and tokens are never logged.
- A disabled or inactive user cannot link or use an existing link.

### Consent page

`GET /api/voice/oauth/authorize?...&lang=ar` renders Arabic RTL copy. Without
`lang`, `Accept-Language` is used. The page sets `Cache-Control: no-store`,
`X-Frame-Options: DENY`, a restrictive CSP and `Referrer-Policy: no-referrer`.

---

## Google Home

Endpoint: `POST /api/google-assistant/fulfillment`
Auth: `Authorization: Bearer <voice access token>` (not the app JWT).

| Intent | Behaviour |
|---|---|
| `action.devices.SYNC` | Lists controllable lights/switches with `OnOff`, plus `Brightness` and `ColorSetting` when the device supports them. `roomHint` is the room name; Arabic and alternate names are sent as nicknames. |
| `action.devices.QUERY` | Returns real `online` from `device.isOnline`, state, brightness and RGB. Inaccessible or unknown devices answer `deviceNotFound`. |
| `action.devices.EXECUTE` | Executes OnOff / BrightnessAbsolute / ColorAbsolute through the shared service, persists state, publishes MQTT and emits socket updates. |
| `action.devices.DISCONNECT` | Revokes the active account link for that user/platform. |

Offline devices answer `deviceOffline`; they never report a fake success.

---

## Amazon Alexa

Endpoint: `POST /api/voice/alexa`
Auth: `Authorization: Bearer <voice access token>` **and** Amazon request
verification.

| Directive | Behaviour |
|---|---|
| `Alexa.Discovery.Discover` | Returns controllable endpoints with Power, Brightness and Color capabilities. |
| `Alexa.PowerController` | `TurnOn` / `TurnOff`. |
| `Alexa.BrightnessController` | `SetBrightness` (0–100). |
| `Alexa.ColorController` | `SetColor` (HSV converted to RGB). |
| `Alexa.ReportState` | Returns current power/brightness/color properties. |
| `Alexa.Authorization.AcceptGrant` | Acknowledged; the OAuth token pair is already issued by the token endpoint. |

### Request verification

`src/middleware/alexaVerifier.js` verifies every request when
`ALEXA_SIGNATURE_VERIFICATION_ENABLED=true` (default):

1. `SignatureCertChainUrl` is HTTPS, host `s3.amazonaws.com`, path starts with
   `/echo.api/`, default port, no credentials/query/fragment.
2. The certificate chain is fetched (5s timeout, no redirects, cached 24h) and
   validated to Amazon Root CA 1, including the `echo-api.amazon.com` SAN and
   current validity.
3. The RSA-SHA1 signature over the exact raw request bytes matches.
4. `request.timestamp` is within 150 seconds.
5. The application ID matches `ALEXA_SKILL_ID` when set.

Malformed or unverifiable requests answer `401 INVALID_ALEXA_REQUEST`. The raw
body is captured by a dedicated parser mounted before the global JSON parser.

---

## Permissions

Every listing, query and command re-runs the same checks as the app:

- `accessService.resolveApartmentAccess` / `resolveDeviceAccess`
- `DEVICE_CONTROL` or `DEVICE_CONTROL_ALL`
- Platform admins may control everything; organization viewers and unit viewers
  may not control devices.
- Residents only see rooms/devices explicitly assigned to them or created by
  them.
- Portfolio staff only see units inside their organization scope.
- A device in another household answers `deviceNotFound` (no existence leak).

Linking does **not** grant permission by itself; it only identifies the user.
Revoking a link, deactivating the user, or removing a membership takes effect on
the next request.

---

## State, errors and audit

- `online` is `device.isOnline`; there is no hardcoded online state.
- A command is persisted, published to MQTT and broadcast on the existing
  `/ws/device`, `/ws/user` and `/ws/room-user` events. v1 has no hardware
  acknowledgement, so success means “accepted and published”, not “device
  confirmed”.
- Audit rows (`VoiceAuditLog`) record platform, actor, device/unit/room, command,
  result, error code, request ID and latency. Tokens, passwords and provider
  payloads are never stored.

| Internal code | Google | Alexa |
|---|---|---|
| `DEVICE_NOT_FOUND`, `FORBIDDEN` | `deviceNotFound` | `NO_SUCH_ENDPOINT` |
| `DEVICE_OFFLINE` | `deviceOffline` | `ENDPOINT_UNREACHABLE` |
| `DEVICE_NOT_SUPPORTED`, `UNSUPPORTED_COMMAND`, `INVALID_BRIGHTNESS`, `INVALID_COLOR` | `functionNotSupported` | `NOT_SUPPORTED_IN_CURRENT_MODE` |
| anything else | `hardError` | `INTERNAL_ERROR` |

---

## Local testing

```bash
npm run test:voice
```

The suite boots the full server and covers:

- disabled flags (404)
- redirect URI and response-type validation
- Arabic consent page
- wrong password and request reuse
- hashed tokens at rest
- single-use codes, refresh rotation and revocation
- Google SYNC/QUERY/EXECUTE/DISCONNECT
- Alexa discovery, Power/Brightness/Color/ReportState
- offline and cross-household denial
- resident vs owner scoping
- signature rejection
- audit rows

It expects the standard test MongoDB on `127.0.0.1:27019` and runs with
`MQTT_ENABLED=false`, `SCHEDULER_ENABLED=false` and
`ALEXA_SIGNATURE_VERIFICATION_ENABLED=false`.

CI runs this suite in `.github/workflows/ci.yml`.

---

## Enabling in production

1. Confirm the Google and Alexa console projects are owned by Contech.
2. Add the OAuth client ID/secret and exact redirect URIs to the server `.env`.
3. Set a dedicated `VOICE_TOKEN_SECRET` (do not rely on the `JWT_SECRET`
   fallback), then restart the API.
4. Enable one platform at a time, starting with Google:
   `VOICE_GOOGLE_ENABLED=true`.
5. Link a test account, run discovery, then test on/off, brightness, color,
   offline behaviour and an account with no access.
6. Repeat for `VOICE_ALEXA_ENABLED=true`.
7. Keep `ALEXA_SIGNATURE_VERIFICATION_ENABLED=true` and set `ALEXA_SKILL_ID`.
8. Verify revocation: disconnect in the assistant, then confirm the old token
   answers `401`.

Roll back by setting the flag to `false`; the linking endpoints and fulfillment
stop answering and existing app behaviour is unchanged.

---

## Deferred to v2

- Climate, locks/security, scenes/routines
- Apple Home / Siri
- Proactive state reporting (Google ReportState / Alexa ChangeReport)
- Per-device voice aliases beyond the existing `nicknames`
- Assistant-driven device creation or room management

## Known gaps

- Platform console ownership, client credentials and redirect URIs must be
  confirmed before either flag is enabled.
- Alexa certification requires a real skill review and a production HTTPS
  endpoint; signature verification is implemented but not yet exercised against
  live Amazon traffic.
- `AcceptGrant` is acknowledged without exchanging the grant code because the
  OAuth token pair is already issued during linking. Revisit if Amazon requires
  a server-side exchange for the chosen linking model.
- The legacy `/api/auth/oauth/*` Google Actions handler still exists but is not
  used by the voice fulfillment. Remove it once the Google console points at
  `/api/voice/oauth/*`.
