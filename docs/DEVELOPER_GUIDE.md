# Developer guide — public metrics and server-driven plans

This is the maintainer/ops guide for the public landing data: the aggregate
metrics endpoint and the plan payload. Client-facing contracts are in
[`CLIENT_ENDPOINTS.md`](./CLIENT_ENDPOINTS.md); endpoint operations and rollout
are in [`PUBLIC_METRICS.md`](./PUBLIC_METRICS.md).

## Architecture

```
Landing (Vercel)
  ├─ GET /api/subscription/plans      → plan cards, currency, copy, badge, limits
  └─ GET /api/public/site-metrics     → metrics strip + dashboard totals
                                             │
Server                                       ▼
  routes/publicRoutes.js             flag check → rate limit → controller
  controllers/public/siteMetricsController.js  response + Cache-Control
  services/siteMetricsService.js     counts, Redis/in-process cache, last-good
  models/{Apartment,Device,Room,Organization}
  scripts/seedSubscriptionLimits.js  safe, fill-only plan/limit seeding
  models/subscriptionSystemModels.js plan fields: currency, descriptionAr, badge
```

The landing has **no hardcoded business numbers and no local plan snapshot**.
If an endpoint cannot be read, the corresponding block is hidden or shows an
error; it never falls back to invented data.

## Files

| File | Responsibility |
|---|---|
| `src/routes/publicRoutes.js` | Mounts `/api/public/site-metrics`; flag checked before the limiter |
| `src/controllers/public/siteMetricsController.js` | 200 payload, `Cache-Control`, 503 on failure |
| `src/services/siteMetricsService.js` | `countDocuments` aggregation, Redis cache, last-good fallback |
| `src/config/features.js` | `PUBLIC_SITE_METRICS_ENABLED` (default `false`) |
| `src/controllers/subscription/subscriptionPlanController.js` | Public plan list, attaches active numeric limits |
| `src/models/subscriptionSystemModels.js` | Plan schema: `currency`, `descriptionAr`, `badge`, `isPublic` |
| `src/models/SubscriptionLimits.js` | Numeric limits keyed by `planName` |
| `src/scripts/seedSubscriptionLimits.js` | Seeds plans/limits; fills only missing values |
| `server.js` | Mounts `/api/public` and `/api/subscription` |
| `test/run-public-metrics.js` | Metrics contract, privacy, caching, and flag tests |
| `test/run-organizations.js` | Plan/limits/badge assertions and seed preservation |
| `.github/workflows/ci.yml` | Runs REST, org, and public-metrics suites |

## Feature flags

| Variable | Default | Effect |
|---|---|---|
| `PUBLIC_SITE_METRICS_ENABLED` | `false` | Off ⇒ `404 PUBLIC_METRICS_DISABLED` and the landing hides the section |
| `PUBLIC_SITE_METRICS_CACHE_TTL_SECONDS` | `600` | Aggregate cache lifetime |
| `ORG_MANAGEMENT_ENABLED` | `false` | Landlord/organization API |
| `ORG_BILLING_ENABLED` | `false` | Organization billing |
| `ORG_INVITES_ENABLED` | `false` | Invitation preview/accept |

Keep the metrics flag off until the production counts are meaningful. The
endpoint is unauthenticated and rate-limited; enabling it early publishes
whatever test/demo rows exist.

## Metrics behaviour

- Counts: all apartments, all devices, all rooms, organizations with
  `status: "active"`.
- Payload: `data.metrics[]` plus `updatedAt`. Aggregate-only by design.
- Cache: Redis in production, in-process in tests; TTL from
  `PUBLIC_SITE_METRICS_CACHE_TTL_SECONDS`.
- Rate limit: 60 requests/minute/IP, counted **after** the flag check.
- DB failure: serve the last good value in this process if present; otherwise
  `503 METRICS_UNAVAILABLE`.
- `Cache-Control: public, max-age=60, stale-while-revalidate=300`.

Privacy invariants — do not add any of these to the payload:

- tenant/user names, addresses, emails, phone numbers
- user counts
- online/offline or alert state
- IDs, per-tenant rows, or raw query results

`test/run-public-metrics.js` asserts these invariants. Extend it when changing
the aggregation.

## Enabling public metrics

1. Review the raw totals first:

   ```bash
   ssh root@88.222.220.235
   docker exec contech-api node -e 'const m=require("mongoose");(async()=>{
     await m.connect(process.env.MONGODB_URI);
     const A=require("./src/models/Apartment"),D=require("./src/models/Device"),
           R=require("./src/models/Room"),O=require("./src/models/Organization");
     console.log({
       units: await A.countDocuments({}),
       devices: await D.countDocuments({}),
       rooms: await R.countDocuments({}),
       portfolios: await O.countDocuments({status:"active"})
     });
     await m.disconnect();
   })()'
   ```

2. If the numbers are test/demo data, stop and clean them first. Do not enable
   the flag to make the landing look populated.
3. Back up the env file, set the flag, and restart only the API:

   ```bash
   cd /opt/contech-smart-home-app
   cp .env .env.bak.$(date +%Y%m%d%H%M%S)
   sed -i '/^PUBLIC_SITE_METRICS_ENABLED=/d' .env
   printf '\nPUBLIC_SITE_METRICS_ENABLED=true\n' >> .env
   docker compose restart api
   ```

4. Verify:

   ```bash
   curl -sS https://api-bridge.contech-iot.com/api/public/site-metrics
   ```

   Expect `200`, four numeric entries, and no extra fields.

5. Reload the landing in EN and AR, desktop and mobile. The strip and dashboard
   totals must show the same numbers as the API.

### Rollback

```bash
cd /opt/contech-smart-home-app
sed -i '/^PUBLIC_SITE_METRICS_ENABLED=/d' .env
printf '\nPUBLIC_SITE_METRICS_ENABLED=false\n' >> .env
docker compose restart api
```

The endpoint returns `404` again and the landing hides the block on its next
load. No client release is needed.

## Seeding plans and limits

```bash
docker exec contech-api npm run seed:limits
```

The seeder is idempotent and deliberately conservative:

- Creates missing features/plans/limits.
- Fills `currency` and `descriptionAr` only when missing/empty.
- Keeps an existing `badge` in sync with `most_popular`.
- Fills missing limit leaves (for example `members`) without overwriting
  admin-edited values.

Run it after a deploy if a plan was created before these fields existed. To
change pricing, copy, or limits, edit the admin data or the seed defaults; the
seeder will not revert an existing value.

## Tests

| Command | Coverage |
|---|---|
| `npm test` | Full REST suite |
| `npm run test:organizations` | Org layer, plans, limits, badge, seed preservation |
| `npm run test:public-metrics` | Metrics shape, privacy, caching, flag-off 404, 503 |
| `npm run test:voice` | Voice OAuth linking, Google/Alexa commands, permissions, revocation, audit |

Tests expect a single-node MongoDB replica set. The suites in this repo were
run against `127.0.0.1:27019`; CI uses service containers on `27017`.

Minimum check before committing a change in this area:

```bash
npm test
npm run test:organizations
npm run test:public-metrics
npm run test:voice
npx eslint src server.js test/run-public-metrics.js test/run-organizations.js test/run-voice.js
```

## Voice assistant layer

Google Home and Alexa deliberately share one path:

```
adapter (Google intent / Alexa directive)
  -> voiceAuth (opaque bearer token -> active VoiceAccountLink -> User)
  -> VoiceControlService (accessService checks, state, MQTT, sockets, audit)
  -> voiceDeviceMapper (assistant payload shapes)
```

Files:

| File | Role |
|---|---|
| `src/routes/voiceRoutes.js` | OAuth authorize/token/revoke, form parsing, rate limits |
| `src/controllers/voice/voiceOAuthController.js` | Consent page, login, code/token/revoke handlers |
| `src/services/voice/voiceTokenService.js` | Opaque tokens, HMAC hashes, rotation, revocation |
| `src/models/VoiceAccountLink.js` | One active link per platform/user; token hashes |
| `src/models/VoiceOAuthRequest.js` | Single-use consent request bound to client/redirect/state |
| `src/models/VoiceAuthorizationCode.js` | Single-use, hashed authorization codes |
| `src/models/VoiceAuditLog.js` | Command audit trail (no secrets) |
| `src/services/voice/voiceControlService.js` | Shared listing/query/execute + permissions |
| `src/services/voice/voiceDeviceMapper.js` | Google/Alexa payload translation incl. HSV↔RGB |
| `src/middleware/voiceAuth.js` | Bearer-token authentication |
| `src/middleware/alexaVerifier.js` | Amazon certificate/signature/timestamp verification |
| `src/controllers/google-assistant/fulfilment-handler.js` | Google SYNC/QUERY/EXECUTE/DISCONNECT |
| `src/controllers/voice/alexaController.js` | Alexa discovery/directives/report state |
| `src/routes/googleAssistantRoutes.js` | Google endpoint + `VOICE_GOOGLE_ENABLED` gate |
| `src/routes/alexaRoutes.js` | Alexa endpoint + `VOICE_ALEXA_ENABLED` gate |

Non-negotiable invariants:

- Both flags stay `false` until console credentials are configured and tested.
- Never authorize from the token alone: every command re-resolves household
  access through `accessService`.
- Never report `online: true` unless `device.isOnline` is true.
- Never return or log a plaintext token, password, or raw provider payload.
- Only lights/switches are exposed; unsupported device types stay hidden.
- New assistant payload fields must be additive; app socket events keep their
  existing shape.

Full contract and rollout steps: [`VOICE_ASSISTANTS.md`](./VOICE_ASSISTANTS.md).

## Deployment

1. Push to `main`. CI runs the REST, organization, public-metrics, and voice
   suites.
2. `Publish Docker Image` builds and pushes `ghcr.io/<owner>/contech-iot-server`.
3. `Deploy to VPS (main -> production)` checks out the same SHA on
   `/opt/contech-smart-home-app`, runs `scripts/provision-secrets.sh`, and
   restarts the stack.
4. Verify `GET /health` is `200`, `GET /api/public/site-metrics` reflects the
   intended flag state, and the voice flags are still off unless a console
   rollout is in progress.
5. If a deploy is bad, redeploy the previous known-good SHA (for this pass,
   backend `5f4ee6a`; landing rollback is a Vercel rollback).

Docs-only commits still trigger the deploy workflow. Expect one restart.

## Adding a plan field

1. Add it to `subscriptionPlanSchema`.
2. Return it from `getPlans` automatically (the controller spreads the
   document); no allowlist to update.
3. Add a safe default/fill rule to `seedSubscriptionLimits.js` if old rows need
   it.
4. Extend the TypeScript type and rendering in the landing's `src/lib/api.ts`
   and `Plans.tsx`.
5. Add an assertion to `test/run-organizations.js` or
   `test/run-public-metrics.js`.
6. Document it in `CLIENT_ENDPOINTS.md`.

Keep the change additive: old clients ignore unknown fields.

## Troubleshooting

| Symptom | Likely cause | Fix |
|---|---|---|
| Metrics `404 PUBLIC_METRICS_DISABLED` | Flag not set or not `true` | Set env and restart API |
| Metrics `503 METRICS_UNAVAILABLE` | DB aggregation failed, no last-good value | Check API logs and Mongo health |
| Metrics `429 RATE_LIMITED` | >60 requests/min/IP | Wait; check for a retry loop |
| Landing strip missing | Endpoint off/failed/empty/all-zero | Expected; do not add a fallback |
| Plans missing `currency`/`descriptionAr` | Old rows, seeder not run | `npm run seed:limits` |
| Wrong plan highlighted | `badge` edited or seed not run | Set `most_popular` on the intended plan |
| Browser CORS error | Origin missing from `ALLOWED_ORIGINS` | Add the landing origin server-side |
| Stale metrics | Cache TTL not elapsed | Wait up to the TTL or restart API |

## Known gaps

- Production currently contains test/demo units and devices, so metrics stay
  off. Clean the data before enabling.
- Plan **feature names** are localised in the landing, not the server. A new
  server feature without a mapping falls back to English.
- There is no self-serve Enterprise plan; the “Contact sales” CTA for >10 units
  is decided but not implemented.
- Organization invites need an `/invite/:token` acceptance surface before
  `ORG_INVITES_ENABLED` can be enabled.
- The landing has no Business/Enterprise checkout flow; plan CTAs point at the
  app.
- Voice assistants are built and tested but disabled. Console ownership,
  credentials, redirect URIs, and Alexa certification still need to be
  completed before the flags can be turned on. See
  [`VOICE_ASSISTANTS.md`](./VOICE_ASSISTANTS.md).
