# Mosquitto with Contech ESP presence

`Dockerfile` builds `plugins/contech_presence.c` against the same Alpine/Mosquitto
2.0.18 base as the runtime image and copies the resulting shared object into a
clean `eclipse-mosquitto:2.0.18` image.

## Why

The API is an MQTT client. When an ESP loses power or its Wi-Fi drops, Mosquitto
does not send the API a "client disconnected" message. The existing
`home-automation/esp/{espId}/disconnect` topic only helps when the ESP itself
publishes it (normally as its Last Will), and the deployed room-ESP protocol does
not guarantee that.

The plugin requires **no firmware change**:

1. It watches the normal auth publish on `home-automation/esp/{espId}/auth`.
2. It remembers `MQTT clientId -> espId -> roomId` from that message.
3. It publishes a retained event on `contech/presence/esp/{espId}` when the
   client connects/authenticates and when Mosquitto disconnects it.
4. The API subscribes to `contech/presence/esp/+` and updates the room's
   `esp_component_connected` flag.

For an abrupt cable/power loss, Mosquitto closes the client after the MQTT
keepalive timeout, then emits the same disconnect event. Detection latency is
roughly `keepalive × 1.5`; a keepalive of `0` disables this detection. The
plugin logs a warning at auth time if it sees `keepalive = 0`, because there is
no broker-only way to distinguish a healthy idle device from a dead one in that
case.

## Build and run

From the repository root:

```bash
docker compose build mqtt-broker
docker compose up -d mqtt-broker
docker compose logs -f mqtt-broker
```

The log should contain:

```text
contech_presence: loaded (presence prefix: contech/presence/esp)
```

The broker configuration loads the plugin with:

```conf
plugin /mosquitto/plugins/contech_presence.so
plugin_opt_presence_prefix contech/presence/esp
```

If you enable the optional `acl_file`, grant the API's MQTT user read access to
`contech/presence/#` (the plugin publishes as the broker, so ESP write ACLs do
not need to change).

## Dynamic security (per-board MQTT credentials)

Per-board credentials are opt-in. The default `mosquitto.conf` path is
unchanged, so deploying the image does not alter production behaviour.

To enable the dynsec plugin:

1. Set `MQTT_DYN_SEC_ENABLED=true` for the `mqtt-broker` service.
2. Set `MQTT_DYN_SEC_ADMIN_USERNAME` and `MQTT_DYN_SEC_ADMIN_PASSWORD` in
   `.env` (the same values are used by the API provisioning service).
3. Recreate the broker. On first boot `dynsec-entrypoint.sh` creates
   `/mosquitto/data/dynamic-security.json` from the admin credentials and starts
   Mosquitto with the plugin appended to the existing config.
4. Start the API. It creates/repairs the shared `contech-shared` dynsec role for
   `MQTT_USERNAME`, because the plugin applies default-deny ACLs to
   `password_file` users too.

The host-side bootstrap is also available:

```bash
bash scripts/provision-mqtt-dynsec.sh
```

Board clients are created by the API as `board_<roomId>` and receive only:

```text
home-automation/esp/<esp_id>/#        read/write/subscribe
home-automation/esp/room/<roomId>/#   read/subscribe
```

The shared account remains broad during the migration. Do not remove it until
every board has been re-provisioned with its per-board credentials.

## Manual test payload

The API treats these as presence events. A live ESP is not required to verify
the server half:

```bash
mosquitto_pub -h 127.0.0.1 -p 1884 \
  -t 'contech/presence/esp/test-esp' \
  -m '{"online":false,"espId":"test-esp","roomId":"<room-object-id>","source":"manual"}'
```

Use the real `espId` and room `_id` from the deployment. The event is retained;
publish `online:true` afterwards if you do not want to leave a test offline
marker behind.
