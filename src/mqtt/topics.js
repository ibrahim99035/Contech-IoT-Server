/**
 * MQTT topic constants, subscription list, and topic-pattern matchers.
 * Centralizes all topic strings so handlers and the router stay in sync.
 * @module mqtt/topics
 */

// Inbound topics the server subscribes to
const SUBSCRIPTIONS = [
  { topic: 'home-automation/+/state', description: 'device state topics' },
  { topic: 'home-automation/+/status', description: 'device status topics' },
  { topic: 'home-automation/room/+/state', description: 'room state topics' },
  { topic: 'home-automation/esp/+/compact-state', description: 'ESP compact state topics' },
  { topic: 'home-automation/esp/+/auth', description: 'ESP auth topics' },
  { topic: 'home-automation/esp/+/status', description: 'ESP status topics' },
  { topic: 'home-automation/esp/+/disconnect', description: 'ESP disconnect topics' },
  { topic: 'home-automation/esp/+/ota/req', description: 'ESP OTA request topics' },
  { topic: 'home-automation/esp/+/diag', description: 'ESP diagnostic topics' },
  { topic: 'contech/presence/esp/+', description: 'broker ESP presence topics' }
];

// Outbound topic builders
const topics = {
  espAuthResponse: (espId) => `home-automation/esp/${espId}/auth/response`,
  espCompactResponse: (espId) => `home-automation/esp/${espId}/compact-state/response`,
  espRoomStateUpdate: (roomId) => `home-automation/esp/room/${roomId}/state-update`,
  espRoomBulkUpdate: (roomId) => `home-automation/esp/room/${roomId}/bulk-update`,
  espRoomTaskUpdate: (roomId) => `home-automation/esp/room/${roomId}/task-update`,
  roomCommand: (roomId) => `home-automation/esp/room/${roomId}/cmd`,
  otaCheck: (boardId) => `home-automation/esp/${boardId}/ota/check`,
  otaManifestResponse: (boardId) => `home-automation/esp/${boardId}/ota/res/manifest`,
  otaChunkResponse: (boardId) => `home-automation/esp/${boardId}/ota/res/chunk`,
  deviceState: (deviceId) => `home-automation/${deviceId}/state`,
  deviceStatus: (deviceId) => `home-automation/${deviceId}/status`,
  deviceTask: (deviceId) => `home-automation/${deviceId}/task`,
  roomState: (roomId) => `home-automation/room/${roomId}/state`
};

const ROUTE_PATTERNS = {
  'device-state': /^home-automation\/([^/]+)\/state$/,
  'device-status': /^home-automation\/([^/]+)\/status$/,
  'room-state': /^home-automation\/room\/([^/]+)\/state$/,
  'esp-compact-state': /^home-automation\/esp\/([^/]+)\/compact-state$/,
  'esp-auth': /^home-automation\/esp\/([^/]+)\/auth$/,
  'esp-status': /^home-automation\/esp\/([^/]+)\/status$/,
  'esp-disconnect': /^home-automation\/esp\/([^/]+)\/disconnect$/,
  'esp-ota-req': /^home-automation\/esp\/([^/]+)\/ota\/req$/,
  'esp-diag': /^home-automation\/esp\/([^/]+)\/diag$/,
  'esp-presence': /^contech\/presence\/esp\/([^/]+)$/
};

/**
 * Match an inbound topic against the known routes.
 * @param {string} topic
 * @returns {{ type: string, id: string } | null} route + captured id, or null
 */
function matchTopic(topic) {
  for (const [type, pattern] of Object.entries(ROUTE_PATTERNS)) {
    const match = topic.match(pattern);
    if (match) {
      return { type, id: match[1] };
    }
  }
  return null;
}

module.exports = { SUBSCRIPTIONS, topics, matchTopic };