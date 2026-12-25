# Contech IoT — AWS Migration Plan (free-tier first)

Status: **saved plan — no AWS/repo/VPS changes applied**
Date: 2026-12-19
Source host: `root@88.222.220.235`, `/opt/contech-smart-home-app` (shared VPS)
Source commit: `d33460e` (local tree has uncommitted `scripts/provision-secrets.sh` and `test-reports/*`)
Target: Amazon Web Services using **Free Tier / credits only** for Phase 1
Domain: `contech-iot.com` (DNS currently at Hostinger `ns1/ns2.dns-parking.com`)

---

## 1. Purpose and scope

Move **everything Contech runs on the VPS** to AWS without changing app, firmware, room, voice or landlord behaviour:

- Node.js API + Socket.IO
- MongoDB 7 single-node replica set (`rs0`)
- Redis 7 / BullMQ queue (including a pending delayed job)
- Mosquitto MQTT broker (TLS 8883, WebSocket 9002, presence plugin, password auth)
- nginx reverse proxy + Let's Encrypt TLS
- OpenObserve + Vector observability stack (separate Compose project on the same host)
- Runtime secrets, deploy pipeline, DNS, backups, monitoring

Not in scope:

- The Vercel landing site (`contech-iot.com` apex/www).
- The other stacks on the VPS (`rihla-prod`, Portainer, BoxBox, etc.) — they stay.
- App feature work (voice enablement, billing, invites).
- Multi-AZ / HA (Phase 2, after free tier or credits).

Success means: identical public contract, identical TLS hostnames, no device re-flash, no app update, same feature flags, $0 cash cost during Phase 1, and a tested rollback.

---

## 2. Ground truth measured on the VPS (2026-12-19)

| Item | Measured value |
|---|---|
| Host | 1 vCPU, 3.8 GiB RAM, 2 GiB swap (1 GiB used), 48 GB disk (24 GB free) |
| Docker / Compose | 29.1.3 / v5.7.0 |
| Contech Compose project | `contech-smart-home-app` (services `mongodb`, `mqtt-broker`, `redis`, `api`, `nginx`, `mongo-express`) |
| API image | `ghcr.io/ibrahim99035/contech-iot-server:latest`, 413 MB, Node 22 Alpine, non-root, healthy |
| Runtime RAM (actual) | api 121 MB, mongo 62 MB, redis 3.4 MB, mqtt 2.5 MB, nginx 2 MB, mongo-express 38 MB |
| MongoDB | 7.0, `rs0` PRIMARY at `mongodb:27017`, 29 collections, 61 documents, data < 1 MB, keyfile auth |
| MongoDB users | `admin` (root; what `MONGODB_URI` uses), `contech_admin`, `contech_user` |
| Mongo backups | daily 02:15 cron, 14-day local retention, latest archive **8.3 KB** |
| Redis | 7-alpine, 6 keys, 3.4 MB used, AOF on, `noeviction`, one delayed BullMQ job |
| Mosquitto | 2.0.18 custom image with `contech_presence.so`, 8883 TLS, 1884/9002 internal, `persistence true`, data 12 KB |
| nginx | 80/443, TLS SAN `api-bridge.contech-iot.com` + `mqtt.contech-iot.com`, expires **2027-02-20** |
| Cert renewal | certbot `standalone`, repository-managed hooks installed by `scripts/install-certbot-hooks.sh`: pre stops `contech-nginx`, deploy copies certs/restarts nginx/syncs MQTT TLS, post ensures nginx is running |
| OpenObserve | separate project `/opt/openobserve`, v1.1.2, 567 MB data, 231 MB RAM, 7-day retention, basic-auth at `/logs/` |
| Vector | 12.8 MB RAM, docker_logs + host_metrics + API `/metrics`, writes to OpenObserve |
| DNS | Hostinger nameservers; `api-bridge` and `mqtt` A records → `88.222.220.235`; **TTL 7199 s (~2 h)** |
| `.env` | 33 keys, 1,640 bytes |
| OpenObserve `.env` | 15 keys, 570 bytes |
| Tooling on workstation | no `aws` CLI, no `terraform` installed |
| Mail | Nodemailer `service: 'gmail'` (465/587, not port 25) |

Consequence: the data footprint is tiny (Mongo dump 8 KB, Redis 6 keys, Mosquitto 12 KB). The migration risk is **not** data volume; it is DNS/TLS, MQTT device reconnects, fitting into 1 GiB RAM, secret handling and deploy-path changes.

---

## 3. Decisions

### 3.1 Locked for Phase 1

| # | Decision | Choice |
|---|---|---|
| D1 | Budget | **Free Tier / credits only for Phase 1**; $0 cash target; hard budget alerts |
| D2 | Compute | **One EC2 `t3.micro`** (2 vCPU burst / 1 GiB), x86_64, Ubuntu 24.04 |
| D3 | Disk | **30 GB gp3** EBS (Free Tier limit) + 2 GB swap file |
| D4 | Architecture | Single AZ, public subnet + Elastic IP + strict security group (no NAT/ALB/NLB) |
| D5 | Database | Self-managed MongoDB 7 in Compose (single-node `rs0`); **keep all three users** |
| D6 | Cache/queue | Self-managed Redis 7 in Compose (`noeviction`, lower `maxmemory` for 1 GiB host) |
| D7 | DNS | **Keep Hostinger** nameservers; switch `api-bridge` and `mqtt` A records to the EIP |
| D8 | TLS | **Copy existing cert + `/etc/letsencrypt`**; certbot renewal after cutover |
| D9 | Secrets | **SSM Parameter Store SecureString** (free Standard tier); rotate non-JWT at cutover, keep JWT |
| D10 | Registry | **Keep GHCR**; add MQTT broker image publish in CI so the micro does not compile it |
| D11 | CI/CD | **GitHub Actions OIDC → SSM Run Command**; no inbound SSH, no long-lived AWS keys |
| D12 | Observability | **OpenObserve starts fresh/empty** (no 567 MB history). Disable it if the micro is memory-tight; CloudWatch free tier as fallback |
| D13 | Backups | Daily `mongodump` → S3 (Free Tier 5 GB) + weekly/low-cost EBS snapshot if inside free allowance |
| D14 | Cutover | Final dump + restore, then DNS switch; old stack stopped and retained 14 days. Default window: **weekday 00:00–03:00 UTC** (03:00–06:00 Cairo) |
| D15 | Region | **`me-central-1` (UAE)** if `t3.micro` shows Free Tier eligible; otherwise `eu-central-1` |

### 3.2 User answers applied

- **Free resources only** → t3.micro, 30 GB gp3, no paid managed services, no ALB/NLB/NAT, no Route 53 health check. §15 explains how the 6-month credit plan affects this and the required exit path.
- **OpenObserve history** → start fresh (do **not** migrate the 567 MB).
- **Secret rotation** → rotate Mongo root, Mongo app users, Redis, MQTT and Mongo-Express passwords at cutover; **do not rotate `JWT_SECRET`** at cutover (keeps users logged in). Rotate JWT in a separate announced window later.
- **Mongo app users** → recreate **both** `contech_user` and `contech_admin` with fresh passwords on the new host and store those passwords in SSM.
- **Cutover window** → no decision needed from the user; default weekday 00:00–03:00 UTC, confirmed again at T-48 h.

### 3.3 Free-tier account reality check (do this first)

AWS changed the Free Tier on **15 July 2025**:

- **Legacy account (created before that date):** 750 h/month `t2.micro`/`t3.micro`, 30 GB EBS, 750 h public IPv4, 5 GB S3, 1 GB snapshot storage, for 12 months from sign-up. This design fits.
- **New account (created on/after that date):** no permanent 750 h EC2 pool. It gets **US$100 sign-up credits + up to US$100 activity credits**, valid on the Free plan for **6 months or until credits run out**, whichever comes first. Eligible types include `t3.micro`. Public IPv4 (~$3.60/month) and small snapshots draw down credits. When the plan ends, **the account closes unless upgraded to paid**.

Before provisioning, check Billing → Free Tier / Credits and record: account age, credit balance, expiry date, and whether the account is on Legacy or Free plan. Plan the exit from §15.2 **before** cutover if the expiry is less than 60 days away.

---

## 4. Target architecture — Phase 1 (free tier)

```
Hostinger DNS (unchanged nameservers)
  api-bridge.contech-iot.com  A  ->  Elastic IP
  mqtt.contech-iot.com        A  ->  Elastic IP
  contech-iot.com / www       ->  Vercel (untouched)
                    |
                    v
+---------------------------------------------------------------+
| AWS me-central-1        VPC 10.20.0.0/16                      |
|  public subnet 10.20.1.0/24                                    |
|  +----------------------------------------------------------+  |
|  | EC2 t3.micro  Ubuntu 24.04  Elastic IP  (IMDSv2 only)     |  |
|  | 30 GB gp3 + 2 GB swap                                     |  |
|  | SG inbound: 80/tcp, 443/tcp, 8883/tcp; no 22              |  |
|  |                                                          |  |
|  | Docker Compose project: contech-smart-home-app           |  |
|  |   nginx :80/:443 -> api:5000, mqtt-ws:9002, obs:5080/logs|  |
|  |   api :5000        (127.0.0.1 only)                       |  |
|  |   mongodb :27017   (127.0.0.1 only, rs0, 0.25 GB cache)   |  |
|  |   redis :6379      (127.0.0.1 only, noeviction, 64 MB)    |  |
|  |   mqtt :8883 TLS, :1884/:9002 internal                    |  |
|  |   mongo-express :8081 (127.0.0.1 only)                    |  |
|  |                                                          |  |
|  | separate project: /opt/openobserve (fresh, empty data)   |  |
|  |   joins contech-smart-home-app_contech-network            |  |
|  +---------------------------+------------------------------+  |
|                              |                                 |
|  EBS gp3 30 GB (encrypted)   |  weekly/limited DLM snapshot    |
|  S3: mongodump archives (5 GB free)                            |
|  SSM Parameter Store: /contech/prod/env                        |
|  CloudWatch: free-tier metrics/alarms + SNS email              |
+---------------------------------------------------------------+

GitHub Actions (main) --OIDC--> IAM role --SSM Send-Command--> EC2
```

### Phase 2 (only after Phase 1 is stable, credits end, or uptime needs justify it)

- Convert to paid (or a funded account) with t3.medium/t3.small (4/2 GB), then ALB + ACM for HTTPS, NLB for 8883, two instances across AZs.
- Mongo → MongoDB Atlas; Redis → ElastiCache; MQTT → AWS IoT Core only if firmware can change.
- Route 53 if ALB/CloudFront make it worthwhile.

---

## 5. Component mapping

| VPS component | AWS Phase 1 (free tier) | Notes |
|---|---|---|
| Host + Docker | EC2 `t3.micro`, Ubuntu 24.04, 30 GB gp3 | Tight RAM; see §6.4 |
| `contech-api` | Same container from GHCR | No app change; `.env` identical except rotated non-JWT secrets; restore `ota-releases` volume and copy the valid `OTA_MANIFEST_PUBLIC_KEY` (OTA uploads fail closed without it) |
| `contech-mongodb` | Same container, EBS volume | Restore from `mongodump`; re-init `rs0`; recreate app users |
| `contech-redis` | Same container | Restore volume to keep delayed job |
| `contech-mqtt` | Same container, EIP:8883 | Image built in CI (not on the micro) |
| `contech-nginx` | Same container | Same vhosts, cert, `/logs/` proxy |
| certbot | Host certbot + copied `/etc/letsencrypt` | Standalone renewal; hooks installed from repo by `scripts/install-certbot-hooks.sh` |
| OpenObserve + Vector | Same project on EC2, **fresh empty data** | 567 MB history not migrated |
| `.env` | SSM SecureString → rendered `.env` at boot/deploy | 0600, root-owned |
| GHCR publish | API unchanged; **add MQTT image publish** | Avoid local compile on 1 GiB |
| SSH deploy | GitHub OIDC + SSM Run Command | Port 22 closed |
| Local Mongo backups | `mongodump` → S3 via rclone + limited snapshots | 14 daily; S3 lifecycle |
| Host metrics/logs | CloudWatch free tier + fresh OpenObserve (if RAM allows) | 10 metrics / 10 alarms / 5 GB logs |
| DNS | Hostinger A records → EIP | TTL 300 s at cutover |

---

## 6. AWS build specification (free tier)

### 6.1 Account and guardrails

- Free-plan/legacy account only; root MFA on; no root access keys.
- AWS Budgets: **$1** alert (actual + forecast) and **$20** safety alert; first two budgets are free.
- Turn on CloudTrail? Trail delivery to S3 is free (first copy of management events), but S3 storage counts. Keep default Event history at no cost; add a small trail only if needed and watch the 5 GB S3 free cap.
- Default EBS encryption is free (uses the AWS-managed key `alias/aws/ebs`).
- No GuardDuty (paid), no Config (paid beyond free rules), no NAT Gateway, no ALB/NLB, no Route 53 hosted zone, no Route 53 health check.
- Tag everything `Project=contech`, `Environment=production`, `ManagedBy=terraform`.

### 6.2 Network

- VPC `10.20.0.0/16`, public subnet `10.20.1.0/24` (EC2 + EIP). No NAT; no private subnet in Phase 1.
- Security group inbound:
  - `80/tcp` from `0.0.0.0/0` (redirect + ACME HTTP-01)
  - `443/tcp` from `0.0.0.0/0`
  - `8883/tcp` from `0.0.0.0/0`
  - no `22`, `5000`, `27017`, `6379`, `1884`, `9002`, `8081`, `5080`
- Outbound: `443` (GHCR, SSM, S3, CloudWatch, Google, Cloudinary, Let's Encrypt, Alexa cert chain), `465/587` (Gmail), DNS `53`.
- Instance metadata: **IMDSv2 required** (`HttpTokens=required`, hop limit 1).
- Public IPv4 billing note: an EIP attached to a running instance is billed as public IPv4 ($0.005/h ≈ $3.60/month). Legacy accounts have 750 h/month free for 12 months; new Free-plan accounts pay from credits. It is required for DNS. Keep only one.

### 6.3 Instance

- AMI: Ubuntu 24.04 LTS x86_64.
- Type: **`t3.micro`** — confirm "Free Tier eligible" in the launch console for the chosen region.
- Root EBS: **30 GB gp3**, encrypted (legacy free tier limit is 30 GB; do not go to 40 GB).
- 2 GB swap file.
- Elastic IP associated with the instance (needed for stable DNS and rollback).
- Instance role (least privilege):
  - `ssm:GetParameter` on `/contech/prod/env` and `/contech/prod/openobserve-env` + `kms:Decrypt` via `alias/aws/ssm`
  - `s3:PutObject`, `s3:ListBucket`, `s3:GetObject` on the backup bucket prefix
  - `cloudwatch:PutMetricData`, `logs:CreateLogStream/PutLogEvents`
  - `ssmmessages:*` for Session Manager / Run Command
- SSM Agent installed and registered. **No inbound SSH**; Session Manager only.
- No long-lived AWS access keys on the host.

### 6.4 Memory plan for 1 GiB (critical)

Measured steady-state (with OpenObserve) is ~474 MB, plus OS/Docker ~200 MB, plus swap. It fits, but there is no room for local builds or spikes.

| Container | New `mem_limit` | Notes |
|---|---|---|
| api | 320m | measured 121 MB |
| mongodb | 384m | add `--wiredTigerCacheSizeGB 0.25` |
| redis | 96m | `--maxmemory 64mb --maxmemory-policy noeviction --appendonly yes` |
| mqtt-broker | 64m | measured 2.5 MB |
| nginx | 32m | measured 2 MB |
| mongo-express | 48m | optional; loopback only |
| openobserve | 320m | fresh data; lower `ZO_MEMORY_CACHE_MAX_SIZE` if needed |
| vector | 64m | measured 13 MB |

Mandatory mitigations:

- **Build MQTT image in CI**, push to GHCR, and `docker compose pull` on EC2. Do not compile on the micro.
- Keep 2 GB swap enabled and monitor swap-in.
- If memory alarms fire or OOM occurs, **disable OpenObserve + Vector** (`docker compose down` in `/opt/openobserve`, remove the `/logs/` nginx block or return 404). No history is lost because it starts fresh.
- Keep Docker log rotation (`10m × 3`) as today.
- Stop non-essential containers during restores.

### 6.5 Terraform layout (new, in `deploy/aws/`)

```
deploy/aws/
  backend.tf          # S3 state bucket in the same account; native S3 lockfile
  providers.tf
  variables.tf        # region, instance_type, domain
  vpc.tf
  security-groups.tf
  iam.tf              # instance role + GitHub OIDC deploy role
  ec2.tf              # AMI lookup, t3.micro, EIP, user-data
  storage.tf          # S3 backup bucket + versioning + lifecycle, public-access block
  backup.tf           # DLM snapshot policy (see cost note)
  monitoring.tf       # SNS + CloudWatch alarms
  ssm.tf              # parameter shell only; values set out-of-band
  outputs.tf          # EIP, instance id, deploy role ARN
```

- Keep `.env` values out of Terraform state; create SSM parameters with CLI/console and use `ignore_changes` or no Terraform resource for the value.
- No DynamoDB lock table (S3 native locking).
- State bucket uses part of the 5 GB S3 free allowance; state is tiny.

---

## 7. Data and secret inventory to move

| Artifact | Size | Method |
|---|---|---|
| `.env` (33 keys) | 1,640 B | Rotate non-JWT values, store in SSM `/contech/prod/env`, render to `0600` |
| `/opt/openobserve/.env` (15 keys) | 570 B | Store in SSM `/contech/prod/openobserve-env` |
| `mongodb/keyfile` | small | Copy, or regenerate and re-init `rs0` |
| `nginx/ssl/*` + `ssl_options.conf` | 44 KB | Copy; verify expiry 2027-02-20 |
| `/etc/letsencrypt/` | small | Copy lineage, account and renewal config; install consolidated hooks with `scripts/install-certbot-hooks.sh` (remove `copy-to-nginx.sh`) |
| `nginx/conf.d/.htpasswd` | small | Copy (OpenObserve basic auth) |
| `mosquitto/config/passwd` | small | Regenerated from new `MQTT_PASSWORD` by `provision-secrets.sh` |
| Mongo data | < 1 MB / 8 KB dump | Final `mongodump` + restore; recreate `contech_user` and `contech_admin` |
| Redis data | 6 keys | Stop Redis, tar `contech-smart-home-app_redis-data`, restore |
| Mosquitto data | 12 KB | Tar `mosquitto/data` |
| OTA releases | per-release image (max 520,192 B) + manifest + metadata | Tar `contech-smart-home-app_ota-releases` volume or re-upload signed releases; keep the valid `OTA_MANIFEST_PUBLIC_KEY` in `/contech/prod/env` (uploads fail closed without it) |
| App logs | 48 MB | Skip |
| OpenObserve data | 567 MB | **Skip — start fresh** |
| `.env.bak.*`, `passwd.bak.*` | small | Do not migrate; shred during VPS cleanup |

Mongo specifics:

- Recreate `rs0` with the same member `mongodb:27017` before restore.
- `MONGODB_URI` uses root `admin`.
- Recreate both app users with **new** passwords after rotating:
  - `contech_user` in `contech`: `readWrite` on `contech`, `dbAdmin` on `contech`
  - `contech_admin`: verify current roles at migration time before recreating (captured from `db.getSiblingDB('admin').getUsers()`), then create with a new password
- Store those new passwords in SSM/the team password manager.
- Restore admin-db users only if their hash/credentials matter; recreating with fresh passwords is cleaner.

Redis specifics:

- 6 keys include one delayed BullMQ job (`bull:device-task-queue:*`). Preserve by copying the volume while Redis is stopped.
- Remove the stale `probe` key if it is only diagnostic.

---

## 8. DNS and TLS

- Keep Hostinger nameservers; change only `api-bridge` and `mqtt` A records → EIP. Do not touch Vercel apex/www.
- At **T-48 h** lower both TTLs to **300 s** (currently 7,199 s).
- Copy Let's Encrypt lineage (`api-bridge.contech-iot.com`, SAN includes `mqtt`), renewal config, and account.
- Certbot uses **standalone** and stops `contech-nginx`; keep port 80 open.
- Install consolidated renewal hooks from the repo with `scripts/install-certbot-hooks.sh`: pre `stop-nginx.sh`, deploy `copy-certs.sh`, post `start-nginx.sh`; the obsolete `copy-to-nginx.sh` (`docker-compose` v1, redundant) must be absent.
- After cutover run `certbot renew --dry-run`; optionally force renew in staging first.
- On the old VPS disable this lineage's certbot timer after cutover so it does not fight DNS.
- No Route 53 hosted zone and no ACM certificate in Phase 1 (both cost money/none are needed).

---

## 9. CI/CD changes

1. `docker-publish.yml`:
   - keep API build/push to GHCR;
   - **add MQTT broker build/push** (`ghcr.io/ibrahim99035/contech-mosquitto:<version>`) for amd64 so the micro only pulls.
2. `deploy.yml`:
   - add `permissions` with `id-token` write and `contents` read
   - `aws-actions/configure-aws-credentials@v4` with `role-to-assume: ${{ vars.AWS_DEPLOY_ROLE_ARN }}`
   - `aws ssm send-command` → `scripts/aws/deploy-remote.sh`, wait for completion, print invocation output, fail on non-zero exit
   - remove `VPS_SSH_KEY`, `VPS_HOST`, `VPS_USER`
3. New scripts:
   - `scripts/aws/render-env.sh` — SSM SecureString → `.env` (0600), preserving bytes exactly
   - `scripts/aws/deploy-remote.sh` — fetch/reset, render env, `provision-secrets.sh`, pull images, `docker compose up -d`, wait healthy, smoke test
   - `scripts/aws/restore-mongo.sh` — `rs.initiate` check + `mongorestore --archive --gzip --drop` + user creation
   - `scripts/aws/backup-to-s3.sh` — sets `BACKUP_REMOTE=s3:contech-backups/mongo`
4. OIDC trust restricted to `repo:ibrahim99035/Contech-IoT-Server:ref:refs/heads/main` and the production environment.
5. Reconcile the local uncommitted `scripts/provision-secrets.sh` change before the move. The VPS local `scripts/backup-mongo.sh` modification is overwritten by `git reset --hard` anyway.

Note: `scripts/provision-secrets.sh` calls `docker run ... mongo:7.0` and `eclipse-mosquitto` images and does volume chown; on the micro this is light but run it before heavy containers start.

---

## 10. Backups, DR and monitoring (free tier)

### 10.1 Backups

- Daily `mongodump --archive --gzip` to S3 via rclone using the instance role; 14 daily + 3 monthly; bucket versioning on, public access blocked; lifecycle expires old versions.
- EBS snapshot: **weekly** DLM snapshot, retain 2. Snapshots bill used blocks (~2–4 GB × $0.05 ≈ $0.10–0.20/month). Legacy free tier includes 1 GB snapshot storage; the rest is cents or covered by credits. If strict $0 is required, skip snapshots and rely on S3 dumps + ability to rebuild (document that EBS snapshot is the paid convenience).
- OpenObserve: no historical data; 7-day internal retention.
- Quarterly restore drill into the scratch stack; record restore time.
- Test `mongorestore` from the newest archive **before** cutover.

### 10.2 Monitoring (stay inside free tier)

- CloudWatch agent: mem/disk/swap + basic metrics (stay under 10 custom metrics).
- Alarms (≤10):
  1. EC2 status check failed
  2. CPU > 80% for 15 min
  3. disk > 80%
  4. memory > 85%
- SNS email subscription for alarms.
- No Route 53 health check ($0.50/month). Use a free external uptime monitor (e.g. UptimeRobot free) on `https://api-bridge.contech-iot.com/health/ready` and optionally a GitHub Actions scheduled check.
- Logs: CloudWatch Logs free tier 5 GB (avoid shipping noisy request logs if OpenObserve is running; ship only errors/host syslog). If OpenObserve is disabled for memory, ship API logs to CloudWatch.
- MQTT 8883 monitoring: external uptime monitor TCP check if available, plus OpenObserve/API logs and device presence checks.

---

## 11. Cutover runbook

### T-14 days — provision and rehearse

1. Confirm account type/credits/expiry (§3.3); set $1 and $20 budgets.
2. Provision VPC, SG, EC2 `t3.micro`, EIP, IAM, S3, DLM, SSM parameters, alarms.
3. Install Docker/Compose, clone repo at `/opt/contech-smart-home-app`, install SSM agent and certbot, enable 2 GB swap.
4. Copy certs, `.htpasswd`, keyfile; restore the latest Mongo dump; start stack with fresh OpenObserve (or disabled).
5. Test before DNS using `/etc/hosts` or:
   ```bash
   curl --resolve api-bridge.contech-iot.com:443:<EIP> https://api-bridge.contech-iot.com/health/ready
   ```
   and MQTT against the EIP with the cert / temporary hosts entry.
6. Run §12 checklist.
7. Rehearse rollback.

### T-7 days — dress rehearsal

- Restore newest backup on AWS; compare collection counts and user logins.
- Verify BullMQ delayed job and Mosquitto presence plugin.
- Verify OpenObserve fresh instance or disabled mode; `/logs/` behaves accordingly.
- Confirm GHCR MQTT image pull + SSM deploy end-to-end.
- Check memory/swap during a full restart + dump.

### T-48 h

- Lower `api-bridge` and `mqtt` TTLs to 300 s; verify.
- Confirm certificate validity (>30 days) or plan renewal.
- Confirm default window (weekday 00:00–03:00 UTC).

### T-0 — cutover (60–90 min)

1. Confirm AWS stack healthy on EIP, memory OK.
2. On the old VPS freeze writes and device traffic:
   ```bash
   cd /opt/contech-smart-home-app
   docker stop contech-api contech-mqtt
   ```
3. Final dumps:
   ```bash
   docker exec contech-mongodb mongodump -u admin -p "$MONGO_ROOT_PASSWORD" \
     --authenticationDatabase admin --db contech --archive --gzip > /tmp/contech-final.archive.gz
   ```
4. Freeze Redis and Mosquitto, tar data:
   ```bash
   docker stop contech-redis contech-mqtt
   docker run --rm -v contech-smart-home-app_redis-data:/data -v /tmp:/backup alpine \
     tar czf /backup/redis-data.tgz -C /data .
   tar czf /tmp/mosquitto-data.tgz -C /opt/contech-smart-home-app/mosquitto data
   ```
5. Generate new non-JWT secrets (Mongo root, `contech_user`, `contech_admin`, Redis, MQTT, Mongo-Express), update `.env` in SSM, copy certs/keyfile/`/etc/letsencrypt`/`.htpasswd`, dumps and tarballs to AWS.
6. Restore on AWS: Mongo (`rs.initiate`, `mongorestore --archive --gzip --drop`), create app users, Redis volume, Mosquitto data, OTA releases volume, deploy/start stack.
7. Verify locally via EIP; confirm smoke checklist.
8. Switch Hostinger A records to the EIP.
9. Watch propagation and device reconnect:
   ```bash
   dig +short api-bridge.contech-iot.com @1.1.1.1
   dig +short mqtt.contech-iot.com @8.8.8.8
   ```
10. Leave old stack stopped; keep volumes and DNS values for rollback.

### T+1 h / T+24 h / T+72 h

- Check alarms, error logs, queue, device presence, TLS, memory/swap.
- Keep old stack intact.

### T+14 days — cleanup

- Remove Contech cron, containers, volumes, nginx vhost/certs, `/opt/contech-smart-home-app`, `/opt/openobserve` only after confirming no co-tenant uses `contech-smart-home-app_contech-network`.
- Shred `.env.bak.*` and `passwd.bak.*`.
- Keep final Mongo dump offsite.
- Do not touch `rihla-prod` or other stacks; never run a global `docker system prune`.

---

## 12. Verification checklist

- [ ] `/health` → `200`
- [ ] `/health/ready` → `200`
- [ ] `/api/subscription/plans` → `200` with the same three plans
- [ ] `/api/organizations` without token → `401 NO_TOKEN`
- [ ] Public metrics route → `404` (flag off)
- [ ] Bad login → `401`
- [ ] Voice Google/Alexa fulfillment endpoints → `404 VOICE_*_DISABLED`
- [ ] Voice authorize unknown client → `404 invalid_client`
- [ ] `/admin/` serves AdminJS; login works
- [ ] Socket.IO handshake works
- [ ] `/logs/` → `401` without basic auth, `200` with (or intentional 404 if OpenObserve disabled)
- [ ] `/metrics` → `403` from internet
- [ ] MQTT TLS 8883 on `mqtt.contech-iot.com` authenticates and publishes
- [ ] MQTT WebSocket `wss://mqtt.contech-iot.com/` connects
- [ ] Device/room command round-trips
- [ ] Presence online/offline events appear
- [ ] BullMQ delayed job intact (or knowingly absent)
- [ ] Certificate valid; `certbot renew --dry-run` passes; consolidated hooks installed, `copy-to-nginx.sh` absent
- [ ] `/api-docs` returns 404; OTA admin REST rejects unauthenticated calls; AdminJS OTA page requires an admin session
- [ ] CloudWatch alarms OK; SNS test email received; budget alerts active
- [ ] `5000`, `27017`, `6379`, `1884`, `9002`, `8081`, `5080` not reachable from internet
- [ ] Feature flags unchanged: `ORG_MANAGEMENT_ENABLED=true`, billing/invites false, voice/public metrics false/unset
- [ ] Memory steady-state < 800 MB used, swap not thrashing
- [ ] Existing JWTs still valid (JWT secret not rotated)

---

## 13. Rollback

1. Revert Hostinger A records to `88.222.220.235`.
2. On VPS: `docker start contech-api contech-mqtt contech-redis`.
3. Verify `/health/ready` locally then publicly after TTL (≤5 min).
4. If AWS accepted writes during the window, dump AWS Mongo and restore into old Mongo.
5. Keep AWS stack stopped for 48 h, then fix forward or destroy.

Rollback loses only writes made on AWS during the window; keep the window short.

---

## 14. Risks and gotchas

| Risk | Mitigation |
|---|---|
| Free-plan ends at 6 months or credits exhausted, **account closes** | Check expiry now; upgrade to paid before expiry or plan migration; budget alerts |
| Public IPv4 ~$3.60/mo not free on new plan | Draws from credits; legacy has 750 h free; include in budget; only one IP |
| 1 GiB RAM OOM | Mem limits §6.4, swap, CI-built MQTT image, disable OpenObserve/Vector if needed |
| Mongo WiredTiger cache default too high for 1 GiB | `--wiredTigerCacheSizeGB 0.25` |
| DNS TTL was 2 h | Lower to 300 s at T-48 h |
| Two brokers accepting devices | Stop old `contech-mqtt` before DNS switch |
| Devices cache IP | Stop old broker to force reconnect; monitor presence |
| Certbot rate limits | Copy cert; staging for tests; renewal after cutover |
| ACM cert can't be exported to Mosquitto | No ALB/ACM in Phase 1; keep nginx + certbot |
| Mongo keyfile / `rs0` mismatch | Re-init `rs0` with `mongodb:27017` |
| App users missing from `contech` dump | Recreate both with new passwords; store in SSM |
| Redis delayed job lost | Volume tar while stopped; restore before first start |
| OpenObserve network name | Create `contech-smart-home-app_contech-network` before starting OpenObserve |
| `.env` quoting (`#` in passwords) | Render byte-for-byte; never shell-source |
| SSM 4,096-char limit | `.env` is 1,640 B; split per key if it grows |
| IMDSv2 | Host scripts only; containers do not need AWS creds |
| GHCR rate limits / private image | Add read token if package becomes private |
| Gmail SMTP | 465/587 allowed; port 25 unused |
| No SSH access if SSM agent fails | User-data installs SSM; test Session Manager before cutover; temporary SG rule to admin IP as emergency only |
| Weak snapshot/backup coverage on free tier | Daily S3 dumps; verify restore; optional weekly snapshot |
| Shared VPS cleanup | Only Contech resources; never global prune |

---

## 15. Cost and free-tier exit

### 15.1 Phase 1 running cost

| Item | Legacy 12-month account | New Free-plan account (Jul 2025+) |
|---|---|---|
| EC2 `t3.micro` 750 h | $0 | ~$7–8/mo from credits (depends on region) |
| 30 GB gp3 EBS | $0 | ~$2.4/mo from credits |
| Public IPv4 (EIP) | $0 (750 h free) | ~$3.65/mo from credits |
| Weekly snapshots (used blocks) | within 1 GB free; cents over | ~$0.10–0.20/mo from credits |
| S3 dumps/state (< 5 GB) | $0 | $0 (within 5 GB free) |
| SSM Parameter Store / SSM Run Command | $0 | $0 |
| CloudWatch (≤10 metrics/alarms) | $0 | $0 (within allowances) |
| Data transfer out | small (≤100 GB/mo allowance) | small |
| Egress/monitoring | free external uptime monitor | free external uptime monitor |
| **Cash** | **$0** | **$0 while credits last** |
| **Credit draw** | n/a | **~$14–16/month** → ~$90–100 over 6 months, inside $100–200 credits |

### 15.2 Exit before free plan ends

- If new Free-plan account: record credit expiry; convert to a paid account at least **14 days before** expiry. Budget for **~$35–45/month** on-demand (t3.micro or t3.small + 30–40 GB gp3 + IPv4 + S3 + CloudWatch), or less with Savings Plans; the current VPS is similar or cheaper.
- If legacy account: 12 months free; plan for conversion in month 10.
- Do not run production on an account that will auto-close without an owner. Decide owner and payment method before cutover.

---

## 16. Implementation backlog (not executed yet)

### P0 — decisions/checks

- [ ] Check AWS account type, credits, expiry; set $1 and $20 budgets.
- [ ] Confirm `t3.micro` is Free Tier eligible in `me-central-1`; else `eu-central-1`.
- [ ] Reconcile local `scripts/provision-secrets.sh`; commit or stash `test-reports/*`.
- [ ] Capture roles of `contech_admin` and `contech_user` before migration.
- [ ] Decide if weekly EBS snapshot is allowed (cents) or strict $0 (skip).
- [ ] Install AWS CLI v2 + Terraform (or use CloudShell).

### P1 — infrastructure

- [ ] `deploy/aws/` Terraform (VPC, SG, t3.micro, EIP, IAM, S3, DLM, alarms).
- [ ] SSM parameters `/contech/prod/env` and `/contech/prod/openobserve-env`.
- [ ] EC2 user-data: Docker, Compose, SSM agent, certbot, 2 GB swap, `/opt` layout.
- [ ] `scripts/aws/*` scripts.
- [ ] Update compose for free-tier limits: mem limits, Mongo cache, Redis 64 MB; add `MQTT_IMAGE` env for CI-built broker image.
- [ ] Remove/disable OpenObserve + Vector fallback path documented.

### P2 — pipeline

- [ ] GitHub OIDC provider + deploy role.
- [ ] Add MQTT image build/publish to `docker-publish.yml`.
- [ ] Rewrite `deploy.yml` to SSM Run Command; remove VPS secrets.
- [ ] Manual `workflow_dispatch` smoke-test path.

### P3 — cutover

- [ ] Copy certs, `.htpasswd`, keyfile, `/etc/letsencrypt`.
- [ ] Restore Mongo, Redis, Mosquitto; start OpenObserve empty.
- [ ] Run §12 against the EIP.
- [ ] Lower TTLs; execute §11; monitor 72 h.
- [ ] Cleanup old Contech footprint at T+14 d.

### P4 — follow-ups

- [ ] Rotate `JWT_SECRET` in an announced window.
- [ ] Consider 6-hourly Mongo dumps if RPO 24 h is too loose.
- [ ] Restore drill and document RTO.
- [ ] Track credits monthly; plan paid conversion or Phase 2.

---

## 17. What must not change

- Public hostnames/TLS: `api-bridge.contech-iot.com`, `mqtt.contech-iot.com`.
- MQTT ports/protocol: 8883 TLS, WebSocket on 443.
- Feature flags:
  - `ORG_MANAGEMENT_ENABLED=true`
  - `ORG_BILLING_ENABLED=false`
  - `ORG_INVITES_ENABLED=false`
  - `VOICE_GOOGLE_ENABLED` / `VOICE_ALEXA_ENABLED` unset/false
  - `PUBLIC_SITE_METRICS_ENABLED` unset/false
- Mongo database `contech`, replica set `rs0`, root auth model, both app users.
- Redis `noeviction` (value lowered to 64 MB only), `appendonly yes`.
- Mosquitto topic structure, presence prefix `contech/presence/esp`, password auth.
- Compose project/path names (`contech-smart-home-app`, `/opt/contech-smart-home-app`).
- Landing on Vercel and existing app/firmware behaviour.
- `JWT_SECRET` unchanged at cutover so app sessions survive.
