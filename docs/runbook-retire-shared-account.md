# Runbook: disable the shared MQTT broker account

**Scope of the change: disable one client (`contech`). No role is modified and
no ACL is removed.** Disabling the client closes the exposure because a
disabled client cannot authenticate, so every ACL its role holds becomes inert.
Undoing it is one command that enables the client again; nothing about the
role, its ACL entries, allow/deny values or priorities is reconstructed.

This is deliberately a manual operator procedure. There is no script in this
repository that strips ACLs or deletes roles: removing ACLs needs a dependency
review and is not this change.

## Why not remove the ACLs

1. A disabled client cannot connect, so the fleet-wide credential is unusable
   immediately; nothing else in the broker configuration changes.
2. A role can have other consumers. Removing its entries can silently break
   access you have not inspected, and restoring them depends on writing back
   exactly the original entries. That is a separate change with its own window
   and approval.

## Preconditions

Every line must be true before step 1. If any one is not, the answer is **not
yet**.

1. **The API has its own identity, proven on the production broker (`B0a`).**
   - Environment on the production API uses `MQTT_API_USERNAME=contech-api`
     and `MQTT_API_PASSWORD=<secret>` (not the shared `MQTT_USERNAME=contech`),
     and the API has restarted on that identity. At startup the app ensures
     the `api-server` role and `contech-api` client exist
     (`ensureApiIdentity`) and reads them back to verify:
     - publish `home-automation/esp/room/+/#` (room commands / updates)
     - publish `home-automation/esp/+/auth/response`,
       `home-automation/esp/+/compact-state/response`,
       `home-automation/esp/+/ota/check`,
       `home-automation/esp/+/ota/res/manifest`,
       `home-automation/esp/+/ota/res/chunk`,
       `home-automation/+/state`, `home-automation/+/status`,
       `home-automation/+/task`, `home-automation/room/+/state`
     - receive/subscribe only the API's inbound topics
       (`home-automation/+/state`, `home-automation/+/status`,
       `home-automation/room/+/state`, ESP auth/compact/status/disconnect/
       ota/req/diag, `contech/presence/esp/+`)
   - Prove the effective permissions on the production broker and record the
     transcript with host and time:
     1. publish a room command as `contech-api` — **accepted**;
     2. receive a board status — **delivered**;
     3. publish into a board tree (`home-automation/esp/<espId>/auth`) —
        **refused**;
     4. subscribe to a room command topic
        (`home-automation/esp/room/<roomId>/cmd`) — **refused**.
   - The production broker log shows the most recent connection for the API's
     client id under username `contech-api`, and it has not dropped since.
2. **Nothing is connected to the production broker under the shared account
   (`B0b`).** Read the production broker log immediately before the change:
   every connection authenticated as `contech` is closed and none has opened
   since the API switched. A staging transcript is not evidence for production.
3. **A named approver and timestamp are recorded for this cutover.** Record
   them in the change record before step 1. Also confirm no other production
   change is happening in the same window: no deploy, no certificate renewal,
   no database work.

The broker log proves which clients connected and under which username. It
does not prove what they did afterwards, and it is only as fresh as the log;
read it immediately before the command.

## What changes

| item | what happens |
| --- | --- |
| client `contech` | **disabled** (`disabled: true`) |
| shared role (and its ACLs) | **not touched** |
| role `api-server` and client `contech-api` | not touched |
| board roles/clients `board_<roomId>` | not touched |
| broker process, listeners, certificates | not touched |

## Steps

1. Record the starting state in the change record.

   ```bash
   mosquitto_ctrl -u "$MQTT_DYN_SEC_ADMIN_USERNAME" \
     -h mqtt.contech-iot.com -p 8883 --cafile <ca> \
     dynsec getClient contech
   ```

   Expect `disabled: false` and the expected roles. If it already shows
   `disabled: true`, stop — someone else changed it.

2. Copy the dynsec state file (read-only backup, never restore over production
   unless the broker is off-script).

   ```bash
   sudo cp /var/lib/docker/volumes/<project>_mosquitto-data/_data/dynamic-security.json \
     /root/dynsec-$(date -u +%Y%m%dT%H%M%SZ).json
   sudo chmod 600 /root/dynsec-*.json
   ```

   On the Compose host the live file is
   `./mosquitto/data/dynamic-security.json` (or inside the container at
   `/mosquitto/data/dynamic-security.json`).

3. Disable only the shared client. One command.

   ```bash
   mosquitto_ctrl -u "$MQTT_DYN_SEC_ADMIN_USERNAME" \
     -h mqtt.contech-iot.com -p 8883 --cafile <ca> \
     dynsec disableClient contech
   ```

4. Confirm the result is `disabled: true`, and confirm the role is untouched.

   ```bash
   mosquitto_ctrl ... dynsec getClient contech   # expect disabled: true
   mosquitto_ctrl ... dynsec getRole contech-shared  # ACLs still present
   ```

5. Observe for 15 minutes. Do not declare success early; look:

   - the API still commands a room and the board reacts;
   - the broker log shows no `Not authorized` for any `board_` identity;
   - the broker log shows no successful connection as `contech`;
   - anything that was using `contech` fails at connect, not halfway through a
     publish.

6. If anything is wrong, restore with one command.

   ```bash
   mosquitto_ctrl -u "$MQTT_DYN_SEC_ADMIN_USERNAME" \
     -h mqtt.contech-iot.com -p 8883 --cafile <ca> \
     dynsec enableClient contech
   ```

   Confirm `disabled: false` and re-run the observations. If the client cannot
   be re-enabled, restore the dynsec file copied in step 2 and restart the
   broker; that is the only safe path once the change is off-script.

7. Record the result in the change record: approver, timestamp, the before and
   after `getClient contech` output, the `getRole` check, the observation
   window, and whether anything was restored.

## Not in this change

- Removing ACLs from the shared role (needs its own dependency review).
- Deleting the client or role (not reversible with one command, and removes
  the record needed to restore).
- Changing any board role, board client, certificate, listener or broker
  cipher configuration.

## Code check available before the change

`src/retirement.js` encodes the same preconditions for evidence checks:
`assertRetirementAllowed` refuses unless the API identity exists, carries the
`api-server` role with required ACLs, has a fresh verification against the
same broker URL covering all four effective-permission checks, the broker
connected-client list shows the API under the new identity and nothing under
the shared identity, and a named approval is younger than two days. It does
not perform the disable itself.
