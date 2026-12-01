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

const { espRoomMappings, roomEspConnections } = require('../context');
const Room = require('../../models/Room');
const { updateRoomEspStatus } = require('./roomHandler');
const { handleEspDisconnection } = require('./espHandler');
const logger = require('../../config/logger');

function normalizeId(value) {
  return value === undefined || value === null || value === '' ? null : String(value);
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

    if (mapping) {
      // Use the authenticated mapping when available: it carries the room the
      // ESP actually belongs to and removes the compact-state/auth entry too.
      await handleEspDisconnection(espId);
      const mappedRoomId = normalizeId(mapping.roomId);
      if (mappedRoomId && mappedRoomId !== roomId) {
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

module.exports = { handleEspPresenceMessage };
