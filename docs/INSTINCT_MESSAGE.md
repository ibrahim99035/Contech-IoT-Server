# Message for Instinct

**From:** Contech IoT Server  
**Date:** 2026-12-24  
**Subject:** OTA server work — please ask Mahmoud these questions

Hi Instinct,

We are preparing server support for OTA firmware updates for the ESP boards.
For now, the server side will be **admin-only** for uploading, publishing, and
triggering updates.

We understand Mahmoud/firmware already did some OTA preparation, but we do not
have the details. **Please ask Mahmoud to answer the questions below and share
any existing OTA spec, code, branch, or sample payloads.** We do not want to
implement the server side against the wrong contract.

## 1. What firmware already prepared

1. What OTA preparation is already done? Please share the repo/branch/files,
   spec, or documentation, including any expected server endpoints, MQTT topics,
   or JSON payloads.
2. Which board models/revisions are in scope, and what hardware model string
   should the server use to match a firmware release to a board?
3. What exact file should an admin upload: the raw app `.bin`, a merged `.bin`,
   a manifest, or something else? What is the maximum firmware size?
4. Is there one firmware image per board model, or a separate image per
   individual board?

## 2. Versions and board identity

5. What version format does firmware use: integer build number, semantic
   version, or string? What field/topic reports the current version?
6. How does the board identify itself to the server: `Room.esp_id`,
   `esp_<roomId>`, chip ID, or another ID? When does it report that (on boot,
   MQTT auth, status topic)?
7. When does firmware report its current version and hardware model?

## 3. Triggering and delivery

8. How should a board receive an OTA trigger: an MQTT message, polling an HTTP
   endpoint, or something else? If MQTT, please give the exact topic and JSON
   payload firmware expects.
9. Is the OTA command retained or non-retained? How should the server behave if
   the board is offline when an admin triggers an update?
10. Should the board check for updates on boot/reconnect, or only act when the
    server sends a command? Does firmware need a job/update ID to deduplicate
    repeated commands?
11. If an update is available, what should happen if the board is already on
    the same or a newer version?

## 4. Download and storage

12. What download URL, domain, path, and protocol does firmware expect? Does
    firmware validate the HTTPS/TLS certificate, or does it currently use
    insecure TLS?
13. Can firmware send custom HTTP headers such as `Authorization`, or must any
    token be part of the URL?
14. Does firmware need HTTP `Range`/resume support, or does it always download
    the full file? What timeout, retry, and backoff behavior does it use if
    download fails or power is lost?
15. Does firmware require a specific response header (`Content-Length`, `ETag`,
    `Content-Type`, etc.) or specific file naming?
16. Does firmware expect binaries to come from a CDN/object store, or is a
    server-hosted HTTPS URL acceptable? *(This is what we mean by “storage”:
    where the uploaded firmware binaries live so the boards can download them.)*

## 5. Integrity, flashing, and rollback

17. What security checks does firmware perform: SHA-256/MD5 checksum, signed
    firmware/manifest, pinned public key, secure boot, anti-rollback? Does it
    accept unsigned firmware?
18. If signing is used, which algorithm and key format does firmware expect,
    and how is the public key provisioned?
19. How does flashing work: dual-bank/OTA partition, automatic rollback on
    failed boot? Does firmware allow downgrades or only newer versions?
20. When and how does firmware report success or failure — before or after
    reboot? What exact status values, progress format, and error messages should
    the server expect?
21. Does the update reboot the board or interrupt device control? Is there any
    maintenance-window or safety requirement?
22. How should a failed or bricked board be recovered?

## 6. Status reporting and testing

23. What exact MQTT topic/HTTP endpoint should firmware use for progress and
    final status, and what JSON schema? Does firmware report the new version
    after reboot?
24. Is there a test/staging board and test firmware binary available so we can
    validate OTA end-to-end before production? Who owns it?
25. Are there any other constraints we should know about: memory limits, TLS
    stack, MQTT payload size, HTTP client behavior, interaction with the
    existing configuration `POST /set` flow, or assumptions in Mahmoud’s OTA
    preparation?

## For Instinct

Since OTA is admin-only for now, do you need any app-side OTA status or trigger
screens, or should everything stay in the admin tools? If you want status
visible in the app, tell us what data you would need.

Please forward Mahmoud’s answers and any existing OTA documents/code. If there
is no fixed firmware contract yet, we can draft one from his requirements and
send it back for confirmation.

Thanks.
