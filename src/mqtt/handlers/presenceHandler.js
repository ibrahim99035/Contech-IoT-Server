/**
 * Broker-side ESP presence handler.
 *
 * Mosquitto is the only participant that reliably notices a dead ESP socket
 * (clean disconnect or MQTT keepalive timeout). The presence plugin publishes
 * retained events on `contech/presence/esp/{espId}`; this handler turns those
 * events into the same room status updates the app already consumes.
 *
 * @module mqtt/handlers/presenceHandler
 */

const { espRoomMappings, roomEspConnections, roomPresenceClients } = require('../context');
const Room = require('../../models/Room');
const { updateRoomEspStatus } = require('./roomHandler');
const { handleEspDisconnection } = require('./espHandler');
const logger = require('../../config/logger');

function normalizeId(value) {
  return value === undefined || value === null || value === '' ? null : String(value);
}

function presenceClientId(payload, espId) {
  return normalizeId(payload && payload.clientId) || normalizeId(espId);
}

function addPresenceClient(roomId, clientId) {
  if (!roomId || !clientId) return;
  if (!roomPresenceClients.has(roomId)) {
    roomPresenceClients.set(roomId, new Set());
  }
  roomPresenceClients.get(roomId).add(clientId);
}

function removePresenceClient(roomId, clientId) {
  if (!roomId || !clientId) return;
  const clients = roomPresenceClients.get(roomId);
  if (!clients) return;
  clients.delete(clientId);
  if (clients.size === 0) roomPresenceClients.delete(roomId);
}

function addEspToRoom(roomId, espId) {
  if (!roomEspConnections.has(roomId)) {
    roomEspConnections.set(roomId, new Set());
  }
  roomEspConnections.get(roomId).add(espId);
}

async function removeEspFromRoom(roomId, espId) {
  const connections = roomEspConnections.get(roomId);
  if (!connections) {
    // The broker says this ESP is offline, but this process never saw a live
    // presence for the room (for example, it started between the ESP's online
    // and offline events). The broker is authoritative, so clear the room.
    await updateRoomEspStatus(roomId, false);
    return;
  }

  connections.delete(espId);
  if (connections.size === 0) {
    roomEspConnections.delete(roomId);
    await updateRoomEspStatus(roomId, false);
  }
}

/**
 * Handle a retained/live ESP presence event from the Mosquitto plugin.
 * @param {string} espId
 * @param {object} payload
 */
async function handleEspPresenceMessage(espId, payload) {
  if (!payload || typeof payload.online !== 'boolean') {
    // Empty retained payloads are the normal way to clear a presence topic, so
    // this is debug-level noise rather than a real error.
    logger.debug('Ignoring malformed ESP presence event', { espId });
    return;
  }

  const online = payload.online;
  const mapping = espRoomMappings.get(espId);
  const roomId = normalizeId(payload.roomId) || normalizeId(mapping && mapping.roomId);
  const clientId = presenceClientId(payload, espId);

  if (!espId || !roomId) {
    logger.debug('Ignoring ESP presence event without an ESP or room id', { espId, online });
    return;
  }

  try {
    const room = await Room.findById(roomId).select('_id esp_component_connected');
    if (!room) {
      logger.warn('Ignoring ESP presence event for unknown room', { espId, roomId, online });
      return;
    }

    if (online) {
      addEspToRoom(roomId, espId);
      addPresenceClient(roomId, clientId);

      // /ws/mqtt-bridge and MQTT-auth ESPs also update this field, but the
      // broker presence event is the only signal that survives a server
      // restart. updateRoomEspStatus() is idempotent, so a duplicate event
      // from the auth path does not produce a second socket notification.
      if (!room.esp_component_connected) {
        await updateRoomEspStatus(roomId, true);
      }

      logger.info('ESP presence online', {
        espId,
        roomId,
        clientId: payload && payload.clientId,
        source: payload && payload.source
      });
      return;
    }

    removePresenceClient(roomId, clientId);

    if (mapping) {
      // Use the authenticated mapping when available: it carries the room the
      // ESP actually belongs to and removes the compact-state/auth entry too.
      await handleEspDisconnection(espId);
      const mappedRoomId = normalizeId(mapping.roomId);
      if (mappedRoomId && mappedRoomId !== roomId) {
        removePresenceClient(mappedRoomId, clientId);
        await removeEspFromRoom(mappedRoomId, espId);
      }
    } else {
      await removeEspFromRoom(roomId, espId);
    }

    logger.info('ESP presence offline', {
      espId,
      roomId,
      clientId: payload && payload.clientId,
      reason: payload && payload.reason,
      source: payload && payload.source
    });
  } catch (error) {
    logger.error('Error handling ESP presence event', { espId, roomId, online, error: error.message });
  }
}

/**
 * Clear stale room flags after a restart. The retained ESP status topics are
 * processed first (they resolve the room from the persisted `esp_id`), so any
 * room still marked true here has no live broker presence or retained online
 * status.
 */
async function reconcileRoomEspStatus() {
  const connectedRooms = new Set([...roomEspConnections.keys()].map(String));
  const rooms = await Room.find({ esp_component_connected: true })
    .select('_id')
    .lean();

  let cleared = 0;

  for (const room of rooms) {
    if (!connectedRooms.has(String(room._id))) {
      await updateRoomEspStatus(room._id, false);
      cleared += 1;
    }
  }

  logger.info('ESP presence reconciliation complete', {
    checked: rooms.length,
    cleared
  });

  return cleared;
}

module.exports = { handleEspPresenceMessage, reconcileRoomEspStatus };
