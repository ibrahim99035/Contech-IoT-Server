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
