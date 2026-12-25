# Contech IoT Server — Deployment Hardening Plan

Status: implemented (2026-12-25)
Target: VPS `88.222.220.235`, `/opt/contech-smart-home-app` (shared with `rihla-prod`)
Baseline commit: `78f15aa` (hardening + OTA server); follow-up commit adds the
AdminJS OTA page, documentation cleanup, and consolidated certbot hooks.

## Context

The live Compose stack is healthy (7 days uptime) but the deployment is not
reproducible and exposes the API directly to the internet. This plan closes the
exposure, fixes a data-correctness bug, and makes a fresh host reproducible.

Live facts that shaped the plan:
- nginx reaches the API over the Compose network (`upstream api_backend { server api:5000; }`),
  so the host-published `5000:5000` is only for external/host access.
- Redis runs `allkeys-lru`; BullMQ requires `noeviction` or jobs can be evicted.
- AdminJS uses express-session's in-memory `MemoryStore` in production.
- `mongodb/keyfile`, `mosquitto/config/passwd`, TLS certs, and `.env` are untracked
  and manually provisioned; a fresh host cannot rebuild the stack.
- Certificate renewal is automated via `certbot.timer` + repository-managed
  hooks installed by `scripts/install-certbot-hooks.sh` (pre `stop-nginx`,
  deploy `copy-certs`/MQTT cert sync, post `start-nginx`). The deploy hook
  installs each cert/key atomically with the destination mode from the start
  (`0644` fullchain, `0600` privkey) and reloads nginx after testing the
  configuration; `provision-secrets.sh` also re-asserts `0600` on every
  existing nginx private key on deploy. The obsolete `deploy/copy-to-nginx.sh`
  hook is removed.
- Host: 3.8 GiB RAM, 1 vCPU, ~1.1 GiB swap in use; no memory limits on either stack.

## Decisions

- **mongo-express**: set a password (keep on loopback).
- **Redis**: `noeviction`, `--maxmemory 256mb`.
- **Mongo non-root**: deferred (live replica set + root-owned `/data/db`; low gain,
  real chown risk). Revisit with a backup window.
- **Cert renewal**: hooks consolidated in `scripts/certbot-hooks/` and installed
  idempotently on deploy; verify with `certbot renew --dry-run --no-random-sleep-on-renew`.
- **Delivery**: commit and push to `main`; CI builds/publishes; deploy workflow applies.

## Changes

### P0 — exposure + correctness (`docker-compose.yml`)
- API port `5000:5000` -> `127.0.0.1:5000:5000`.
- Redis `--maxmemory-policy allkeys-lru` -> `noeviction`; `--maxmemory 128mb` -> `256mb`.
- Remove obsolete `version: '3.8'`.

### P1 — hardening
- Add per-container `mem_limit` (memory caps only; host has 1 vCPU):
  api 512m, mongodb 768m, redis 256m, mqtt-broker 128m, mongo-express 128m, nginx 64m.
- AdminJS: persist sessions in MongoDB via `connect-mongo` (`src/config/adminjs.js`),
  collection `adminjs_sessions`, ttl 6 days, `saveUninitialized: false`.
- mongo-express: require `MONGO_EXPRESS_PASSWORD` (VPS `.env` + `.env.example`).
- Swagger `/api-docs` disabled in production/deployment and denied with `404` at
  nginx; OTA admin REST is admin-only and the AdminJS OTA page re-checks admin
  role from the database on every request.
- OTA delivery hardening: mandatory manifest signature verification
  (`OTA_MANIFEST_PUBLIC_KEY`, fail-closed when absent), disk-backed chunk reads
  with mid-transfer file-identity checks, awaited broker PUBACK confirmation for
  QoS 1 publishes, per-room `mqtt_unavailable` isolation on trigger publish
  failures, running-version/downgrade policy enforcement, session retention
  across non-completion `diag` messages, pending-trigger TTL expiry, and
  MongoDB-backed persistence of sessions/pending/recent trigger/observation
  state across deploys and restarts.

### P2 — reproducibility + hygiene
- `scripts/provision-secrets.sh` (idempotent): create `mongodb/keyfile`
  (openssl, 400, 999:999), MQTT `passwd` (`mosquitto_passwd`), verify certs.
  Invoked by the deploy workflow before `up`.
- `server.js`: add `/health/ready` (503 unless Mongo `readyState === 1`);
  keep `/health` as liveness.
- `healthcheck.js` + Compose healthcheck -> `/health/ready`; deploy gate asserts
  `healthy` and fails the job otherwise.
- Remove the hardcoded credential in `mongodb/init/01-init.js` (env-gated user).
- Extend `scripts/scan-secrets.js` key regex to catch `PWD`/`PASSWD`.
- Untrack runtime logs (`mosquitto/logs/*.log`, `nginx/logs/*.log`) so deploys stop
  reverting them and request data leaves the public repo.

## Not in scope
- Mongo non-root (deferred).
- Prometheus `/metrics` wiring / deleting stale alert rules.

## Verification
- `docker compose ps` all healthy; `rs.status().ok`; Redis `noeviction`.
- No `MemoryStore` warning at startup.
- `https://api-bridge.contech-iot.com/health` -> 200; off-host `:5000` closed.
- `https://api-bridge.contech-iot.com/health/ready` -> 200.
- `/api-docs` and `/api-docs*` -> 404 from the public host.
- `/admin/dashboard/ota/releases` without a token -> 401; with a non-admin token
  -> 403; `/admin/pages/ota` redirects unauthenticated users to `/admin/login`.
- OTA release volume mounted at `/app/ota-releases`.
- OTA release uploads require a valid `OTA_MANIFEST_PUBLIC_KEY`; missing key
  fails closed with `503` and malformed key fails with `500`. `provision-secrets.sh`
  validates a configured key on deploy and warns when absent.
- OTA delivery reads image chunks from disk per request (no per-room full image
  buffer), waits for MQTT QoS 1 broker confirmation, records per-room
  `mqtt_unavailable` failures without aborting a trigger batch, enforces
  running-version / downgrade policy, expires pending triggers after
  `OTA_PENDING_TRIGGER_TTL_MS`, persists active sessions and pending trigger
  state across restarts/deploys, and only clears a transfer session on matching
  completion `diag` or idle timeout.
- `docker stats` within caps over 24h; `certbot renew --dry-run` passes.
- Certbot hooks installed from `scripts/certbot-hooks/`; obsolete
  `/etc/letsencrypt/renewal-hooks/deploy/copy-to-nginx.sh` absent; renewal
  leaves nginx and MQTT TLS healthy.

## Rollback
Per-commit `git revert` + redeploy. All state is in named volumes; container
restarts are safe. Immediate hotfix for the port: edit the VPS compose and
`docker compose up -d api`.
