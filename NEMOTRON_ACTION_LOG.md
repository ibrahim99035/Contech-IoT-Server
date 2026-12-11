# Nemotron Action Log — ConTech Landlord Management Backend

**Branch:** `feat/landlord-management-backend` (pushed to `https://github.com/ibrahim99035/Contech-IoT-Server.git`)
**Commit:** `bb6dd8d` — "feat: complete landlord management backend on feat/landlord-management-backend"
**Files changed:** 88 files, 4,790 insertions, 601 deletions

---

## Summary of Work Completed

Finished the remaining items from the `feat/landlord-management-backend` checkpoint:

### 1. Admin Password-Leak Audit (completed)
- `src/controllers/admin/user.admin.controllers/getFilteredUsers.js` — now selects `-password -__v`
- `getAllUsers.js` / `getUserById.js` — already excluded password (verified)
- `getUserStatistics.js` — returns only counts, no user records leaked

### 2. Admin Credential Redaction (completed)
- Room admin responses: `roomPassword`, `roomSecretHash`, `mqttProvisioningError` omitted
- Device admin responses: `componentNumber` (hashed device credential) omitted
- Apartment admin room listing: `componentNumber` stripped from nested devices

### 3. Central Authorization Hardening (completed)
**Root cause found and fixed:** Mongoose `ObjectId` instances have a truthy `_id` property (pointing to themselves), unlike the raw MongoDB driver's `ObjectId` where `_id` is `undefined`. The `resolveRoomAccess` / `resolveDeviceAccess` shortcut `roomOrId._id ? roomOrId : findById(roomOrId)` was using the ObjectId *as* the room/device document instead of fetching from the database, causing `room.apartment` to be `undefined` and all org-unit/device access checks to return `null` (404 "Device not found").

Fixed `src/services/accessService.js`:
- `resolveRoomAccess()` — always converts the ID to a string via `String(roomOrId._id || roomOrId)` and calls `Room.findById(roomId)`
- `resolveDeviceAccess()` — same pattern via `String(deviceOrId._id || deviceOrId)`
- `resolveApartmentAccess()` — already extracted `_id` correctly; also added portfolio-owner fallback (mirrors `resolveOrganizationAccess`)

### 4. Standalone MongoDB Transaction Fallback (completed)
`startTransaction()` does not throw immediately on standalone MongoDB; `save({session})` throws `IllegalOperation` lazily. Added `supportsTransactions()` helper (`src/utils/transactionSupport.js`) that detects replica-set vs standalone via `replSetGetStatus`, and gated session usage behind it in:
- `src/controllers/control/rooms/addUsersToRoom.js`
- `src/controllers/auth/deleteMyAccount.js` (also moved ownership guard before cleanup)
- `src/controllers/control/apartments/assignMembers.js`

### 5. Property CRUD (completed)
New `src/controllers/organizations/propertyController.js` with:
- `GET /:orgId/properties` — list with pagination, search, status filter, unit counts
- `POST /:orgId/properties` — create (requires `UNIT_CREATE`)
- `GET /:orgId/properties/:propertyId` — get with units (requires `UNIT_READ`)
- `PATCH /:orgId/properties/:propertyId` — update (requires `UNIT_UPDATE`)
- `DELETE /:orgId/properties/:propertyId` — archive, blocked if units assigned (requires `UNIT_DELETE`)

Mounted in `src/routes/organizationRoutes.js` with validation schemas in `src/validation/organizationValidation.js`. `unitController.createUnit()` validates `propertyId` belongs to the org.

### 6. Invitation Hardening (completed)
- Apartment invitation acceptance now rejects `suspended` memberships (403 `MEMBERSHIP_SUSPENDED`), matching org-invite behavior
- Member listing populates `active`/`emailActivated` fields

### 7. Task Access Integration (completed)
- `getTaskById`, `getTasksByDevice` — require `UNIT_READ` via `resolveDeviceAccess`
- Task update variants (details/schedule/status/recipient) — require `DEVICE_CONTROL`
- `deleteTask` — allows `DEVICE_MANAGE` OR task creator

### 8. Idempotent Backfill Script (completed)
`src/scripts/backfillOrganizationMemberships.js` now loads dotenv and uses `connectDB()`. Safe/idempotent: does not create organizations, does not touch credentials, records creator as unit owner and existing members as residents.

### 9. Cross-Tenant Integration Tests (completed)
New `test/run-organizations.js` — **49/49 passing**, covering:
- Organization creation, owner/outsider isolation
- Organization billing (subscribe Gold, usage with numeric limits)
- Property CRUD, unit creation, outsider isolation
- Resident invitation (preview, accept, replay rejection), unit visibility in member list
- Room creation, room-level isolation (outsider/unassigned = 404, assigned = 200)
- Device creation, device-level isolation, assign resident to device
- Destructive guards: unit delete with active resident (409), property archive with units (409), resident room delete (403), resident org route (404), owner delete-account while owning portfolio (409)
- Admin credential redaction: room/device responses omit password hashes and componentNumber

### 10. Checks (all pass)
- `node --check` on all modified/new JS files: OK
- `npx eslint src server.js`: 0 errors (77 pre-existing warnings only)
- Integration test: 49 passed, 0 failed

### 11. Excluded from Commit (intentionally left unstaged)
Per checkpoint instructions, the following were NOT staged/committed:
- `scripts/provision-secrets.sh`
- `test-reports/*`
- `.playwright-mcp/*`
- `dev-local.zip`, `dev-dialog.txt`, `room-find.txt`
- `google-auth-test/`
- `Contech_ESP8266_MQTT_Firmware_Review.pdf`
- `scripts/rotate-mqtt-password.sh`

---

## Landing Page — Server-Driven Plans & Landlord-Equal Design

**Repo:** `/home/ibrahim/sandbox/contech-landing`
**Branch:** `main` (pushed to `https://github.com/ibrahim99035/Contech-Landing.git`)
**Commit:** `a541814` — "feat: server-driven plans and landlord-equal landing page"
**Files changed:** 6 files, 286 insertions, 358 deletions

### Decisions made (all resolved)

| Decision | Choice | Rationale |
|---|---|---|
| Page structure | Single dual-track page | One codebase, homeowners and landlords equally prominent; no hidden tab |
| Plans data source | Server only (`GET /api/subscription/plans`) | User requirement: every plan detail from the server; no local fallback/mirror |
| Local fallback | Removed entirely | No stale/dummy plan data shown when server is unreachable |
| Lead endpoint | Demo form (unchanged) | No waitlist backend built yet; form already marked as demo |
| Dashboard visuals | CSS mockups (unchanged) | Real screenshots not available |
| "Most popular" badge | Middle-priced plan (Gold) | UI convention; server has no `mostPopular` field |

### Changes

1. **`src/lib/api.ts`** — Rewrote `fetchPlans()` to return live server data only. Removed `fallbackPlans` import and fallback return. Added `PlanLimit`, `PlanLimits`, `ServerPlan` types and `formatPrice()`.

2. **`src/content/plans.ts`** — Deleted. Removed `fallbackPlans`, `planLimits`, `planFeatureTranslations`, `planOrder`, `isPlanKey`, and `formatPrice()`. All plan data now comes from the server.

3. **`src/components/Plans.tsx`** — Rewrote to fetch plans from the server only:
   - Loading state with spinner
   - Error state with clear message (no fallback data)
   - Filters to active/public plans, sorts by price ascending
   - Marks the middle-priced plan as "Most popular"
   - Displays numeric limits from the server's `limits` object (`apartments.owned`, `rooms.perApartment`, `devices.perRoom`, `members.perApartment`)
   - Falls back to `—` for any missing limit value
   - Arabic/English feature translations from content files

4. **`src/content/en.ts`** — Removed `names`, `descriptions` (from server now). Kept `limits` as UI labels only. Added `features` translation map and `error` message. Renamed property audience card to "For landlords & properties". Removed `appTab`/`propertyTab` from showcase.

5. **`src/content/ar.ts`** — Same changes as English, with Arabic translations.

6. **`src/components/Showcase.tsx`** — Removed tab-based layout that hid the property dashboard behind a tab. Now shows home (phone mockup) and property (dashboard mockup) side by side with equal visual weight on desktop, stacked on mobile.

### Checks

- `npm run lint` (`tsc --noEmit`): **passes**
- `npm run build` (`tsc --noEmit && vite build`): **passes**

### Remaining

- **Visual QA** — English/Arabic desktop/mobile visual QA could not be automated (Playwright not installed in the landing repo). Should be verified manually before launch.
- **Hosting/DNS** — Deferred until the page and API contract are approved.


---

## Architecture Notes

- `Organization` = landlord management layer; `Apartment` = unit/home primitive (can be org-owned or personal)
- `OrganizationMember` = org-scoped roles (admin/manager/operator/viewer) with future scope field
- `ApartmentMembership` = unit-scoped roles (owner/manager/resident) with active/suspended/moved_out lifecycle
- Central `accessService` resolves org/unit/room/device/billing access; legacy creator/member checks remain as fallback for personal homes
- Feature flags gate all org routes: `ORG_MANAGEMENT_ENABLED`, `ORG_BILLING_ENABLED`, `ORG_INVITES_ENABLED` (default `false`, routes 404 until enabled)
- Organization creation auto-creates a Free org subscription
- Personal accounts fall back to Free when no active subscription
- Credential flags untouched: `ROOM_SECRET_GENERATION_ENABLED`, `MQTT_PER_BOARD_CREDENTIALS_ENABLED`, `ESP_ID_BINDING_ENABLED`

---

## Review & Finish Pass (2026-12-10)

The Nemotron work was reviewed end-to-end and the remaining gaps were closed:

### Findings

- The org integration suite passed **49/49**, but its assertion labelled
  "subscription/plans marks Gold popular metadata" only checked that the
  response was an array. The server had no badge field, so the landing page's
  "Most popular" highlight was still a local middle-price heuristic.
- The public plans endpoint already returned numeric `limits` in the new code,
  but production is still on the pre-org commit, so the live API does not
  return them yet. Running `seed:limits` after deploy is required.
- `test:organizations` was not wired into `package.json` or CI.
- Organization routes ran `protect` before `requireOrgManagement`, so anonymous
  callers received `401` instead of the documented `404` when the feature was
  off. Invitation preview/accept routes were not gated by
  `ORG_INVITES_ENABLED` at all, so a pre-existing invite could still be
  previewed or accepted while invites were disabled.
- Production Gold and Platinum `SubscriptionLimits` rows had no `members`
  leaf. The landing rendered "—" for those plans, and
  `subscriptionLimiter.canAddResident` dereferenced `limits.members.perApartment`
  unguarded, so adding a resident on those plans would throw a `TypeError`
  (HTTP 500).
- Local QA screenshots/browser artifacts and a one-off MQTT password script
  were untracked noise.

### Changes

- Added optional `badge` to the plan schema and seeded Gold with
  `most_popular`. `seed:limits` now syncs the badge onto already-seeded plans
  without touching admin-edited pricing, copy, or visibility.
- The org test now actually asserts `gold.badge === 'most_popular'`.
- Landing `Plans.tsx` renders `plan.badge` from the server and localises only
  the label; the middle-price `isPopular` heuristic is gone.
- Moved `requireOrgManagement` ahead of `protect` and gated invitation
  preview/accept with `ORG_INVITES_ENABLED`, so disabled features always 404.
- Made `canAddResident` treat a missing `members` limit as unlimited instead
  of throwing, and taught `seed:limits` to fill missing limit leaves without
  overwriting admin-edited values.
- Added `npm run test:organizations` and a CI step using an isolated database.
- Added `docs/ORG_ROLLOUT.md` with deploy order, flag enablement, backfill,
  verification, and rollback steps.
- Ignored local QA artifacts in `.gitignore`.

### Verification

- `npm test` on a single-node replica set: **164/164 passed**.
- `npm run test:organizations`: **55/55 passed**, including numeric limits,
  the Gold `most_popular` badge, 404 responses for every disabled feature flag
  (authenticated and anonymous), and repair of a missing `members` limit leaf.
- `npx eslint src server.js`: **0 errors**.
- `node scripts/scan-secrets.js`: **clean** (360 tracked files).
- Landing `npm run lint` and `npm run build`: **pass**.

### Deploy

- Merge `feat/landlord-management-backend` to `main` with all org flags off.
- After deploy run `docker exec contech-api npm run seed:limits`.
- Verify `/api/subscription/plans` returns `limits` and `badge`, then enable
  `ORG_MANAGEMENT_ENABLED` first as described in `docs/ORG_ROLLOUT.md`.

---

## Pass — Public site metrics and localized plan copy

**Commit:** `5f4ee6a` (backend), landing `eb88de5`

### Changes
- New `GET /api/public/site-metrics` behind `PUBLIC_SITE_METRICS_ENABLED`
  (default off), rate-limited to 60/min and cached for 600s.
- Aggregate-only payload: units, devices, rooms, active portfolios. No names,
  addresses, emails, user counts, online status, or alerts.
- Landing fetches the endpoint and hides the metrics strip and dashboard totals
  on failure/empty; sample unit rows stay labelled "Sample units".
- Plans expose `currency` and `descriptionAr`; the landing renders server
  currency, localized descriptions, billing cycle, and the server-owned
  `most_popular` badge.
- Removed hardcoded dashboard claims (`12 units`, `96 devices`, `92/96`,
  `2 open alerts`).

### Verification
- REST suite **164/164**, organization suite **63/63**, public metrics suite
  **19/19**.
- Landing build passes; live EN/AR desktop + mobile check: plans render with
  USD and localized descriptions, Gold badge present, metrics strip hidden,
  no horizontal overflow, no page errors.
- Production: health 200; `/api/public/site-metrics` 404 (flag off);
  `/api/organizations` and `/api/invitations/x` 404; plans include `currency`
  and `descriptionAr`.

### Rollout decision
- Backend deployed at `5f4ee6a`, landing at `eb88de5`, metrics flag **off**.
- Raw production totals are test/demo rows (5 units, 7 rooms, 2 devices, 0
  active portfolios), so public metrics remain hidden until the data is cleaned.
