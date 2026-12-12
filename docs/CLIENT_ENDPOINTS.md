# Client API — plans and public metrics

This document covers the endpoints the marketing site and client apps use to
render subscription plans and public site totals. The full authenticated app API
(auth, apartments, rooms, devices, tasks, organizations) is documented in
[`WEBAPP_SPECIFICATION.md`](./WEBAPP_SPECIFICATION.md).

- **Base URL:** `https://api-bridge.contech-iot.com`
- **Format:** JSON. Every response has a `success` boolean.
- **Auth:** none of the endpoints below require a token.
- **CORS:** the API accepts the configured landing/client origins. If a browser
  call fails with a CORS error, fix the server allowlist; do not proxy around it.

---

## Response envelope

Success:

```json
{
  "success": true,
  "message": "Plans retrieved successfully",
  "data": {}
}
```

Error:

```json
{
  "success": false,
  "message": "Human-readable reason",
  "code": "MACHINE_READABLE_CODE"
}
```

Validation errors add an `errors` array. Never branch on `message`; branch on
the HTTP status and `code`.

---

## `GET /api/subscription/plans`

Returns every public, active plan, sorted by `price` ascending. This is the only
source of truth for plan name, price, currency, copy, limits, and badge.

### Request

```http
GET /api/subscription/plans
```

### Response `200`

```json
{
  "success": true,
  "message": "Plans retrieved successfully",
  "data": [
    {
      "_id": "…",
      "name": "free",
      "description": "Basic plan with essential features",
      "descriptionAr": "خطة أساسية بالمميزات الأساسية",
      "price": 0,
      "currency": "USD",
      "billingCycle": "monthly",
      "features": ["Basic Support"],
      "trialPeriod": 0,
      "status": "active",
      "isPublic": true,
      "createdAt": "…",
      "updatedAt": "…",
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

### Plan fields

| Field | Type | Notes |
|---|---|---|
| `name` | string | Stable key: `free`, `gold`, `platinum` |
| `description` | string | English copy |
| `descriptionAr` | string \| absent | Arabic copy. May be missing on old rows; fall back to `description` |
| `price` | number | Amount in `currency`, not minor units |
| `currency` | string | ISO code, server-owned. Never assume USD |
| `billingCycle` | `"monthly"` \| `"yearly"` | Render the matching label |
| `features` | string[] | Feature names. Localisation is client-side |
| `trialPeriod` | number | Trial days; `0` means no trial |
| `badge` | string \| absent | Merchandising key. Only `most_popular` is currently used |
| `limits` | object \| `null` | Numeric limits from the active `SubscriptionLimits` row |

### Limit fields

```
limits.apartments.owned        apartments the user owns
limits.apartments.memberships  apartments the user belongs to
limits.members.perApartment    members per apartment
limits.rooms.perApartment      rooms per apartment
limits.devices.perRoom         devices per room
limits.tasks.perDevice         tasks per device
limits.tasks.totalPerUser      total tasks per user
```

Limit values are admin-managed and can change without a client release. Render
whatever the response contains; do not mirror the numbers in client code.

### Client rules

- Use `currency` + `price` with a locale-aware formatter. Do not hardcode `$`,
  `USD`, or a conversion rate.
- Use `descriptionAr` when the locale is Arabic and the field is present;
  otherwise use `description`.
- Show a badge only when `badge === "most_popular"`. The server decides which
  plan is highlighted.
- If the request fails, show an error state. Do **not** render a cached or
  hardcoded plan snapshot.
- Treat unknown fields as additive; ignore them.

---

## `GET /api/subscription/plans/:id`

Same shape as one item from the list. Returns `404 NOT_FOUND` when the plan does
not exist. Do not use this for the pricing grid; use the list endpoint.

---

## `GET /api/subscription/features`

Public list of feature records:

```json
{
  "success": true,
  "message": "Features retrieved successfully",
  "data": [
    { "_id": "…", "name": "Basic Support", "description": "Email support during business hours" }
  ]
}
```

`GET /api/subscription/features/:id` returns a single feature or `404
NOT_FOUND`.

---

## `GET /api/public/site-metrics`

Aggregate-only totals for the public landing page. **This endpoint is feature
flagged and is currently disabled in production.**

When the flag is off, the route behaves like a missing route:

```http
HTTP/1.1 404 Not Found
```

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

| Key | Meaning |
|---|---|
| `units` | Apartments (homes) |
| `devices` | Devices |
| `rooms` | Rooms |
| `portfolios` | Active organizations |

### Guarantees

The payload contains **only** the four counts above. It never returns names,
addresses, emails, user counts, online/offline status, alerts, IDs, or any
per-tenant row. Do not add such fields.

### Status codes

| Status | Code | Meaning |
|---|---|---|
| `200` | — | Counts returned |
| `404` | `PUBLIC_METRICS_DISABLED` | Flag is off; hide the section |
| `429` | `RATE_LIMITED` | More than 60 requests/minute/IP; retry later |
| `503` | `METRICS_UNAVAILABLE` | Aggregation failed and no last-good value exists |

The response also sets `Cache-Control: public, max-age=60,
stale-while-revalidate=300`.

### Client rules

- If the request returns `404`, fails, times out, is empty, or every value is
  zero, hide the metrics block entirely. Never show placeholder or invented
  numbers.
- Do not cache a metrics payload as a permanent fallback.
- Format compact values per locale (for example `12K`, `١٢ ألف`) at render time.

---

## Voice assistants (Google Home / Alexa)

Voice control is assistant-facing, so **no app or landing change is required**.
Google Home and Alexa link through Contech's OAuth endpoints and call the same
permission checks as the app:

- `GET /api/voice/oauth/authorize` (login + consent page, English/Arabic)
- `POST /api/voice/oauth/authorize`
- `POST /api/voice/oauth/token`
- `POST /api/voice/oauth/revoke`
- `POST /api/google-assistant/fulfillment` (Google)
- `POST /api/voice/alexa` (Alexa)

Both integrations are **disabled by default** (`VOICE_GOOGLE_ENABLED=false`,
`VOICE_ALEXA_ENABLED=false`), in which case these paths answer `404` with
`VOICE_GOOGLE_DISABLED` / `VOICE_ALEXA_DISABLED` or `invalid_client` for
linking. Assistant tokens are opaque, hashed at rest, and never returned to the
app. Existing app endpoints and their responses are unchanged.

v1 covers lights and switches only: on/off, brightness, and color when
supported. See [`VOICE_ASSISTANTS.md`](./VOICE_ASSISTANTS.md) for the full
contract, permission rules and rollout checklist.

---

## Change policy

- New response fields are additive and may appear without notice.
- Removing or renaming a field, or changing its type, is a breaking change and
  requires a client update first.
- Plan copy, prices, currency, badges, and limits are content: they can change
  at any time without a deploy. The client must not assume fixed values.
