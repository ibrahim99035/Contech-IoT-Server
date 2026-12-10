# Landlord / Organization Backend — Rollout Runbook

This document is the operational companion to the `feat/landlord-management-backend`
work. It covers deploy order, feature flags, the membership backfill, verification,
and rollback. It intentionally does **not** change the existing credential flags
(`ROOM_SECRET_GENERATION_ENABLED`, `MQTT_PER_BOARD_CREDENTIALS_ENABLED`,
`ESP_ID_BINDING_ENABLED`).

## 1. Feature flags

All flags default to `false` and are read from the environment (`.env` on the VPS,
bind-mounted through `docker-compose.yml`).

| Flag | Effect when `false` | Effect when `true` |
|---|---|---|
| `ORG_MANAGEMENT_ENABLED` | `/api/organizations` returns `404 ORG_MANAGEMENT_DISABLED` | Organization/portfolio routes are available |
| `ORG_BILLING_ENABLED` | Org subscribe/cancel returns `404 ORG_BILLING_DISABLED` | Owners/admins can subscribe/cancel an org plan |
| `ORG_INVITES_ENABLED` | Org and unit invitations return `404 ORG_INVITES_DISABLED` | Invitations can be created |
| `ORG_INVITE_RETURN_TOKEN` | Token hidden in production | Return the raw token (development only) |

`ORG_INVITE_RETURN_TOKEN` defaults to `true` outside production and `false` in
production unless explicitly set.

## 2. Deploy order

1. Merge `feat/landlord-management-backend` to `main`.
2. The `Publish Docker Image` workflow builds the GHCR image, then
   `Deploy to VPS (main -> production)` pulls it and restarts the stack.
3. Keep **all org flags off** for the first deploy. Existing app/firmware/rooms
   must behave exactly as before.
4. Run the idempotent seed so plans expose numeric limits and the marketing
   badge to the public plans endpoint:

   ```bash
   ssh root@<vps> 'docker exec contech-api npm run seed:limits'
   ```

   `seed:limits` creates missing `SubscriptionLimits` rows, fills any missing
   limit leaf (for example `members.perApartment` on older Gold/Platinum rows)
   without overwriting admin-edited values, and updates the Gold `badge` to
   `most_popular`.

5. Verify the public plans endpoint:

   ```bash
   curl -s https://api-bridge.contech-iot.com/api/subscription/plans \
     | jq '.data[] | {name, badge, limits}'
   ```

   Every plan should now include `limits`, and Gold should include
   `"badge": "most_popular"`.

## 3. Gradual enablement

Enable one flag at a time, restarting only the API container:

```bash
ssh root@<vps>
cd /opt/contech-smart-home-app
cp .env .env.bak.$(date +%Y%m%d%H%M%S)
# add or flip the flag
sed -i 's/^ORG_MANAGEMENT_ENABLED=.*/ORG_MANAGEMENT_ENABLED=true/' .env
docker compose up -d api
```

Verification after each step:

| Step | Check |
|---|---|
| `ORG_MANAGEMENT_ENABLED=true` | `GET /api/organizations` without a token returns `401`, not `404` |
| Backfill | `docker exec contech-api npm run backfill:org-memberships`; then spot-check an apartment's `ApartmentMembership` rows |
| `ORG_BILLING_ENABLED=true` | Subscribe a test org to Gold; `GET /api/organizations/:id/usage` shows Gold limits |
| `ORG_INVITES_ENABLED=true` | Create an invitation; confirm `ORG_INVITE_RETURN_TOKEN=false` in production |

The membership backfill is idempotent: it does **not** create organizations, does
not touch credentials, records the apartment creator as unit owner, and records
existing members as residents.

## 4. Rollback

| Symptom | Action |
|---|---|
| Org routes misbehave | Set the relevant flag back to `false`, `docker compose up -d api` |
| Billing issue | `ORG_BILLING_ENABLED=false`; existing personal subscriptions are unaffected |
| Bad deploy | Re-deploy the previous `main` SHA through the deploy workflow |
| Backfill suspected | It is additive and idempotent; no destructive rollback is needed |

## 5. What must not regress

- Existing personal homes continue to use the creator/member fallback in
  `accessService` when no membership document exists.
- Room/device credential fields (`roomPassword`, `roomSecretHash`,
  `componentNumber`, `mqttProvisioningError`) stay out of admin responses.
- Old APK/app and ESP firmware continue to authenticate and control devices
  with the existing credential flags unchanged.

## 6. Tests

```bash
npm run lint
node test/run-organizations.js      # 55 assertions, needs MongoDB
npm test                            # existing REST suite
node scripts/scan-secrets.js        # if available locally
```

CI runs `npm test` and `npm run test:organizations` against a single-node
MongoDB replica set.
