/*
 * Contech Mosquitto presence plugin.
 *
 * The Node server is an MQTT client, so Mosquitto does not tell it when another
 * client disconnects. This plugin watches the existing ESP auth publish
 * (home-automation/esp/{espId}/auth), learns which MQTT client belongs to which
 * ESP, and publishes retained presence events on:
 *
 *   contech/presence/esp/{espId}
 *
 * The server subscribes to that topic and updates room ESP status. This catches
 * clean disconnects immediately and ungraceful disconnects after the broker's
 * MQTT keepalive timeout, without changing the ESP firmware.
 *
 * Build: see mosquitto/Dockerfile.
 */

#include <ctype.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

#include <mosquitto.h>
#include <mosquitto_broker.h>
#include <mosquitto_plugin.h>

#define DEFAULT_PREFIX "contech/presence/esp"
#define AUTH_TOPIC_PREFIX "home-automation/esp/"
#define AUTH_TOPIC_SUFFIX "/auth"
#define TOPIC_BUFFER_SIZE 512
#define PAYLOAD_BUFFER_SIZE 1024
#define ESCAPED_BUFFER_SIZE 512

struct client_route {
    char *client_id;
    char *esp_id;
    char *room_id;
    struct client_route *next;
};

struct plugin_state {
    mosquitto_plugin_id_t *identifier;
    char prefix[256];
    struct client_route *routes;
};

static char *dup_range(const char *start, size_t length) {
    char *out = mosquitto_malloc(length + 1);
    if (!out) {
        return NULL;
    }
    memcpy(out, start, length);
    out[length] = '\0';
    return out;
}

static char *dup_string(const char *value) {
    if (!value) {
        return NULL;
    }
    return mosquitto_strdup(value);
}

static struct client_route *find_route(struct plugin_state *state, const char *client_id) {
    struct client_route *route = state->routes;

    while (route) {
        if (strcmp(route->client_id, client_id) == 0) {
            return route;
        }
        route = route->next;
    }
    return NULL;
}

static struct client_route *get_or_create_route(struct plugin_state *state, const char *client_id) {
    struct client_route *route = find_route(state, client_id);
    if (route) {
        return route;
    }

    route = mosquitto_calloc(1, sizeof(*route));
    if (!route) {
        return NULL;
    }

    route->client_id = dup_string(client_id);
    if (!route->client_id) {
        mosquitto_free(route);
        return NULL;
    }

    route->next = state->routes;
    state->routes = route;
    return route;
}

static void remove_route(struct plugin_state *state, const char *client_id) {
    struct client_route **link = &state->routes;

    while (*link) {
        if (strcmp((*link)->client_id, client_id) == 0) {
            struct client_route *route = *link;
            *link = route->next;
            mosquitto_free(route->client_id);
            mosquitto_free(route->esp_id);
            mosquitto_free(route->room_id);
            mosquitto_free(route);
            return;
        }
        link = &(*link)->next;
    }
}

static bool other_route_for_esp(
        struct plugin_state *state,
        const char *client_id,
        const char *esp_id) {
    struct client_route *route = state->routes;

    while (route) {
        if (strcmp(route->client_id, client_id) != 0 &&
                route->esp_id &&
                strcmp(route->esp_id, esp_id) == 0) {
            return true;
        }
        route = route->next;
    }
    return false;
}

static char *esp_id_from_topic(const char *topic) {
    size_t prefix_len = strlen(AUTH_TOPIC_PREFIX);
    const char *start;
    const char *slash;

    if (!topic || strncmp(topic, AUTH_TOPIC_PREFIX, prefix_len) != 0) {
        return NULL;
    }

    start = topic + prefix_len;
    slash = strchr(start, '/');
    if (!slash || slash == start || strcmp(slash, AUTH_TOPIC_SUFFIX) != 0) {
        return NULL;
    }

    return dup_range(start, (size_t)(slash - start));
}

static char *json_string_value(const char *json, const char *key) {
    char needle[96];
    const char *cursor;
    const char *end;
    int needle_len;

    if (!json || !key) {
        return NULL;
    }

    needle_len = snprintf(needle, sizeof(needle), "\"%s\"", key);
    if (needle_len <= 0 || (size_t)needle_len >= sizeof(needle)) {
        return NULL;
    }

    cursor = strstr(json, needle);
    if (!cursor) {
        return NULL;
    }

    cursor += needle_len;
    while (isspace((unsigned char)*cursor)) {
        cursor++;
    }
    if (*cursor != ':') {
        return NULL;
    }

    cursor++;
    while (isspace((unsigned char)*cursor)) {
        cursor++;
    }
    if (*cursor != '"') {
        return NULL;
    }

    cursor++;
    end = cursor;
    while (*end && *end != '"') {
        if (*end == '\\' && end[1]) {
            end++;
        }
        end++;
    }
    if (*end != '"') {
        return NULL;
    }

    return dup_range(cursor, (size_t)(end - cursor));
}

static void json_escape(char *destination, size_t destination_size, const char *source) {
    size_t out = 0;

    if (!destination || destination_size == 0) {
        return;
    }

    if (!source) {
        destination[0] = '\0';
        return;
    }

    for (size_t i = 0; source[i] != '\0' && out + 1 < destination_size; i++) {
        unsigned char value = (unsigned char)source[i];

        if (value == '"' || value == '\\') {
            if (out + 2 >= destination_size) {
                break;
            }
            destination[out++] = '\\';
            destination[out++] = (char)value;
        } else if (value == '\n' || value == '\r' || value == '\t') {
            if (out + 2 >= destination_size) {
                break;
            }
            destination[out++] = '\\';
            destination[out++] = value == '\n' ? 'n' : (value == '\r' ? 'r' : 't');
        } else if (value < 0x20) {
            int written = snprintf(destination + out, destination_size - out, "\\u%04x", value);
            if (written < 0 || (size_t)written >= destination_size - out) {
                break;
            }
            out += (size_t)written;
        } else {
            destination[out++] = (char)value;
        }
    }

    destination[out] = '\0';
}

static void publish_presence(
        struct plugin_state *state,
        const char *esp_id,
        const char *room_id,
        const char *client_id,
        bool online,
        int reason) {
    char topic[TOPIC_BUFFER_SIZE];
    char payload[PAYLOAD_BUFFER_SIZE];
    char escaped_esp[ESCAPED_BUFFER_SIZE];
    char escaped_room[ESCAPED_BUFFER_SIZE];
    char escaped_client[ESCAPED_BUFFER_SIZE];
    int topic_len;
    int payload_len;
    int rc;

    if (!state || !esp_id || !client_id) {
        return;
    }

    json_escape(escaped_esp, sizeof(escaped_esp), esp_id);
    json_escape(escaped_room, sizeof(escaped_room), room_id);
    json_escape(escaped_client, sizeof(escaped_client), client_id);

    topic_len = snprintf(topic, sizeof(topic), "%s/%s", state->prefix, esp_id);
    if (topic_len <= 0 || (size_t)topic_len >= sizeof(topic)) {
        mosquitto_log_printf(MOSQ_LOG_WARNING, "contech_presence: presence topic too long for %s", esp_id);
        return;
    }

    payload_len = snprintf(
        payload,
        sizeof(payload),
        "{\"online\":%s,\"espId\":\"%s\",\"clientId\":\"%s\",\"roomId\":\"%s\","
        "\"timestamp\":%lld,\"source\":\"mqtt-broker\",\"reason\":%d}",
        online ? "true" : "false",
        escaped_esp,
        escaped_client,
        escaped_room,
        (long long)time(NULL),
        reason);

    if (payload_len <= 0 || (size_t)payload_len >= sizeof(payload)) {
        mosquitto_log_printf(MOSQ_LOG_WARNING, "contech_presence: presence payload too long for %s", esp_id);
        return;
    }

    rc = mosquitto_broker_publish_copy(
        NULL,
        topic,
        payload_len,
        payload,
        1,
        true,
        NULL);

    if (rc != MOSQ_ERR_SUCCESS) {
        mosquitto_log_printf(
            MOSQ_LOG_WARNING,
            "contech_presence: failed to publish %s for %s (rc=%d)",
            online ? "online" : "offline",
            esp_id,
            rc);
    }
}

static int on_message(int event, void *event_data, void *userdata) {
    struct plugin_state *state = userdata;
    struct mosquitto_evt_message *message = event_data;
    struct client_route *route;
    const char *client_id;
    char *esp_id;
    char *payload;
    char *room_id;

    (void)event;

    if (!state || !message || !message->client || !message->topic) {
        return MOSQ_ERR_SUCCESS;
    }

    esp_id = esp_id_from_topic(message->topic);
    if (!esp_id) {
        return MOSQ_ERR_SUCCESS;
    }

    client_id = mosquitto_client_id(message->client);
    if (!client_id) {
        mosquitto_free(esp_id);
        return MOSQ_ERR_SUCCESS;
    }

    payload = mosquitto_malloc((size_t)message->payloadlen + 1);
    if (!payload) {
        mosquitto_free(esp_id);
        return MOSQ_ERR_NOMEM;
    }

    if (message->payloadlen > 0 && message->payload) {
        memcpy(payload, message->payload, message->payloadlen);
    }
    payload[message->payloadlen] = '\0';
    room_id = json_string_value(payload, "roomId");

    route = get_or_create_route(state, client_id);
    if (route) {
        mosquitto_free(route->esp_id);
        mosquitto_free(route->room_id);
        route->esp_id = dup_string(esp_id);
        route->room_id = dup_string(room_id);
    }

    if (mosquitto_client_keepalive(message->client) == 0) {
        mosquitto_log_printf(
            MOSQ_LOG_WARNING,
            "contech_presence: ESP %s client %s has MQTT keepalive 0; "
            "an abrupt network loss cannot be detected until the TCP socket closes",
            esp_id,
            client_id);
    }

    mosquitto_log_printf(
        MOSQ_LOG_INFO,
        "contech_presence: ESP %s online via client %s (room=%s)",
        esp_id,
        client_id,
        room_id ? room_id : "unknown");

    publish_presence(state, esp_id, room_id, client_id, true, 0);

    mosquitto_free(room_id);
    mosquitto_free(payload);
    mosquitto_free(esp_id);
    return MOSQ_ERR_SUCCESS;
}

static int on_disconnect(int event, void *event_data, void *userdata) {
    struct plugin_state *state = userdata;
    struct mosquitto_evt_disconnect *disconnect = event_data;
    struct client_route *route;
    const char *client_id;

    (void)event;

    if (!state || !disconnect || !disconnect->client) {
        return MOSQ_ERR_SUCCESS;
    }

    client_id = mosquitto_client_id(disconnect->client);
    if (!client_id) {
        return MOSQ_ERR_SUCCESS;
    }

    route = find_route(state, client_id);
    if (!route) {
        return MOSQ_ERR_SUCCESS;
    }

    // The same physical ESP may reconnect with a new MQTT client id before the
    // broker reports the old socket closed. Do not mark it offline while
    // another live client is still mapped to that espId.
    if (route->esp_id && other_route_for_esp(state, client_id, route->esp_id)) {
        mosquitto_log_printf(
            MOSQ_LOG_DEBUG,
            "contech_presence: ESP %s still online via another client; not publishing offline",
            route->esp_id);
        remove_route(state, client_id);
        return MOSQ_ERR_SUCCESS;
    }

    mosquitto_log_printf(
        MOSQ_LOG_INFO,
        "contech_presence: ESP %s offline via client %s (room=%s, reason=%d)",
        route->esp_id ? route->esp_id : "unknown",
        client_id,
        route->room_id ? route->room_id : "unknown",
        disconnect->reason);

    publish_presence(
        state,
        route->esp_id,
        route->room_id,
        client_id,
        false,
        disconnect->reason);

    remove_route(state, client_id);
    return MOSQ_ERR_SUCCESS;
}

static void free_routes(struct plugin_state *state) {
    struct client_route *route = state->routes;

    while (route) {
        struct client_route *next = route->next;
        mosquitto_free(route->client_id);
        mosquitto_free(route->esp_id);
        mosquitto_free(route->room_id);
        mosquitto_free(route);
        route = next;
    }
    state->routes = NULL;
}

int mosquitto_plugin_version(int supported_version_count, const int *supported_versions) {
    for (int i = 0; i < supported_version_count; i++) {
        if (supported_versions[i] == MOSQ_PLUGIN_VERSION) {
            return MOSQ_PLUGIN_VERSION;
        }
    }
    return -1;
}

int mosquitto_plugin_init(
        mosquitto_plugin_id_t *identifier,
        void **userdata,
        struct mosquitto_opt *options,
        int option_count) {
    struct plugin_state *state;
    int rc;

    state = mosquitto_calloc(1, sizeof(*state));
    if (!state) {
        return MOSQ_ERR_NOMEM;
    }

    state->identifier = identifier;
    snprintf(state->prefix, sizeof(state->prefix), "%s", DEFAULT_PREFIX);

    for (int i = 0; i < option_count; i++) {
        if (options[i].key && strcmp(options[i].key, "presence_prefix") == 0 && options[i].value) {
            snprintf(state->prefix, sizeof(state->prefix), "%s", options[i].value);
        }
    }

    *userdata = state;

    rc = mosquitto_callback_register(identifier, MOSQ_EVT_MESSAGE, on_message, NULL, state);
    if (rc != MOSQ_ERR_SUCCESS) {
        mosquitto_free(state);
        return rc;
    }

    rc = mosquitto_callback_register(identifier, MOSQ_EVT_DISCONNECT, on_disconnect, NULL, state);
    if (rc != MOSQ_ERR_SUCCESS) {
        mosquitto_callback_unregister(identifier, MOSQ_EVT_MESSAGE, on_message, NULL);
        mosquitto_free(state);
        return rc;
    }

    mosquitto_log_printf(
        MOSQ_LOG_INFO,
        "contech_presence: loaded (presence prefix: %s)",
        state->prefix);
    return MOSQ_ERR_SUCCESS;
}

int mosquitto_plugin_cleanup(void *userdata, struct mosquitto_opt *options, int option_count) {
    struct plugin_state *state = userdata;

    (void)options;
    (void)option_count;

    if (!state) {
        return MOSQ_ERR_SUCCESS;
    }

    if (state->identifier) {
        mosquitto_callback_unregister(state->identifier, MOSQ_EVT_MESSAGE, on_message, NULL);
        mosquitto_callback_unregister(state->identifier, MOSQ_EVT_DISCONNECT, on_disconnect, NULL);
    }

    free_routes(state);
    mosquitto_free(state);
    return MOSQ_ERR_SUCCESS;
}
