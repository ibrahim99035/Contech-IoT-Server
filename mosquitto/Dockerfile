# Mosquitto with the Contech presence plugin.
#
# The plugin is built against the exact mosquitto-dev version installed in the
# same Alpine base as the runtime image, then copied into a clean broker image.
FROM eclipse-mosquitto:2.0.18 AS plugin-builder

RUN apk add --no-cache --virtual .build-deps gcc musl-dev mosquitto-dev

COPY plugins/contech_presence.c /tmp/contech_presence.c

RUN cc -O2 -fPIC -shared -Wall -Wextra \
    -I/usr/include \
    -o /tmp/contech_presence.so \
    /tmp/contech_presence.c

FROM eclipse-mosquitto:2.0.18

COPY --from=plugin-builder /tmp/contech_presence.so /mosquitto/plugins/contech_presence.so
COPY dynsec-entrypoint.sh /mosquitto/dynsec-entrypoint.sh
RUN chmod +x /mosquitto/dynsec-entrypoint.sh
