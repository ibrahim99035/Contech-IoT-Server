/**
 * ESP MQTT message handlers (auth, compact state, disconnect).
 * @module mqtt/handlers/espHandler
 */

const { context, espRoomMappings, roomEspConnections, roomPresenceClients } = require('../context');
const Device = require('../../models/Device');
const Room = require('../../models/Room');
const { normalizeState } = require('../../websockets/utils/stateUtils');
const { publishEspAuthResponse, publishEspCompactResponse } = require('../publishers/espPublisher');
const { updateRoomEspStatus } = require('./roomHandler');
const otaService = require('../../services/otaService');
const logger = require('../../config/logger');

const ESP_ROOM_ID_PATTERN = /^esp_([0-9a-f]{24})$/i;

/**
 * Resolve the room for an ESP topic after an API restart. The in-memory auth
 * mapping is preferred; otherwise look up the persisted board id. The legacy
 * `esp_<roomId>` alias is accepted only for rooms that have no custom persisted
 * board id.
 * @param {string} espId
 * @returns {Promise<string|null>}
 */
async function resolveRoomIdForEsp(espId) {
  const id = String(espId || '');
  if (!id) return null;

  const mapping = espRoomMappings.get(id);
  if (mapping && mapping.roomId) return String(mapping.roomId);

  const room = await Room.findOne({ esp_id: id }).select('_id').lean();
  if (room) return String(room._id);

  const match = ESP_ROOM_ID_PATTERN.exec(id);
  if (!match) return null;

  const legacyRoomId = match[1].toLowerCase();
  const legacyRoom = await Room.findOne({
    _id: legacyRoomId,
    $or: [
      { esp_id: id },
      { esp_id: { $exists: false } },
      { esp_id: null },
      { esp_id: '' }
    ]
  }).select('_id').lean();
  return legacyRoom ? String(legacyRoom._id) : null;
}

/**
 * Check that the topic-level board id belongs to the room in the auth payload.
 * This prevents a board with a valid credential for its own room from claiming
 * another room. The `esp_<roomId>` alias is only a legacy fallback for rooms
 * with no persisted custom esp_id.
 * @param {string} espId
 * @param {object} room
 * @returns {boolean}
 */
function isEspIdForRoom(espId, room) {
  if (!room) return false;
  const id = String(espId || '');
  if (!id) return false;
  if (room.esp_id) return String(room.esp_id) === id;
  return id === `esp_${room._id}`;
}

/**
 * Normalize the ESP status payload. The firmware LWT is the plain string
 * "offline"; accept JSON and boolean variants as well for compatibility.
 * @param {string} raw
 * @param {object} payload
 * @returns {boolean|null}
 */
function parseEspOnline(raw, payload) {
  const text = String(raw || '').trim().toLowerCase();

  if (text === 'online') return true;
  if (text === 'offline') return false;
  if (text === 'true' || text === '1') return true;
  if (text === 'false' || text === '0') return false;

  if (payload && typeof payload === 'object') {
    if (typeof payload.online === 'boolean') return payload.online;
    if (typeof payload.connected === 'boolean') return payload.connected;

    const status = String(payload.status ?? payload.state ?? '').toLowerCase();
    if (status === 'online' || status === 'true' || status === '1') return true;
    if (status === 'offline' || status === 'false' || status === '0') return false;
  }

  return null;
}

/**
 * The broker presence plugin publishes "online" as soon as it sees the auth
 * request, before this handler has validated the room password. If validation
 * fails, undo that optimistic presence so a room with a bad password does not
 * stay marked connected. A different already-authenticated ESP in the same
 * room keeps the room online.
 */
async function clearFailedAuthPresence(espId, roomId) {
  if (!roomId) return;

  const id = String(roomId);
  const mapping = espRoomMappings.get(espId);
  // A failed attempt against the room this ESP is already authenticated to
  // does not invalidate the existing live session. A failed attempt against a
  // different room should still remove the optimistic presence from that room.
  if (mapping && String(mapping.roomId) === id) return;

  const connections = roomEspConnections.get(id);
  if (!connections) return;

  connections.delete(espId);
  if (connections.size === 0) {
    roomEspConnections.delete(id);
    await updateRoomEspStatus(id, false);
  }
}

/**
 * Handle an ESP authentication request.
 * ESP sends: { roomId, roomPassword }
 * @param {string} espId
 * @param {object} payload
 */
async function handleEspAuthMessage(espId, payload) {
  try {
    const { roomId, roomPassword } = payload;

    if (!roomId) {
      return await publishEspAuthResponse(espId, { success: false, error: 'Room ID is required' });
    }

    const room = await Room.findById(roomId);
    if (!room) {
      return await publishEspAuthResponse(espId, { success: false, error: 'Room not found' });
    }

    const bindingEnabled = String(process.env.ESP_ID_BINDING_ENABLED ?? 'true').toLowerCase() !== 'false';
    if (bindingEnabled && !isEspIdForRoom(espId, room)) {
      await clearFailedAuthPresence(espId, roomId);
      logger.warn('Rejected ESP auth for mismatched board and room', {
        espId,
        roomId,
        roomEspId: room.esp_id
      });
      return await publishEspAuthResponse(espId, {
        success: false,
        error: 'ESP ID does not belong to this room'
      });
    }

    if (room.roomPassword || room.roomSecretHash) {
      if (!roomPassword) {
        await clearFailedAuthPresence(espId, roomId);
        return await publishEspAuthResponse(espId, { success: false, error: 'Room password required' });
      }
      const isMatch = await room.matchRoomPassword(roomPassword);
      if (!isMatch) {
        await clearFailedAuthPresence(espId, roomId);
        return await publishEspAuthResponse(espId, { success: false, error: 'Invalid room password' });
      }
    }

    const devices = await Device.find({ room: roomId }).sort({ order: 1 });

    espRoomMappings.set(espId, {
      roomId,
      roomName: room.name,
      authenticatedAt: new Date(),
      devices: devices.map((d) => ({
        order: d.order,
        deviceId: d._id.toString(),
        deviceName: d.name,
        currentState: d.status
      }))
    });

    if (!roomEspConnections.has(roomId)) {
      roomEspConnections.set(roomId, new Set());
    }
    roomEspConnections.get(roomId).add(espId);

    await updateRoomEspStatus(roomId, true);
    subscribeEspToRoom(espId, roomId);
    try {
      await otaService.recordBoardAuthentication({ roomId, boardId: espId });
    } catch (error) {
      logger.error('Could not record OTA authentication epoch', {
        espId,
        roomId,
        error: error.message
      });
    }

    await publishEspAuthResponse(espId, {
      success: true,
      roomId,
      roomName: room.name,
      availableDevices: devices.map((device) => ({
        order: device.order,
        deviceId: device._id.toString(),
        deviceName: device.name,
        currentState: device.status
      }))
    });

    logger.info('ESP authenticated for room', { espId, roomName: room.name, deviceCount: devices.length });
  } catch (error) {
    logger.error('Error handling ESP auth', { espId, error: error.message });
    await publishEspAuthResponse(espId, { success: false, error: 'Server error during authentication' });
  }
}

/**
 * Handle an ESP compact state message (e.g. "21" = order 2, on).
 * @param {string} espId
 * @param {string} compactMessage
 * @param {object} payload
 */
async function handleEspCompactStateMessage(espId, compactMessage, payload) {
  try {
    const compactState = payload.compactState || compactMessage.trim();

    if (typeof compactState !== 'string' || compactState.length !== 2) {
      return await publishEspCompactResponse(espId, {
        success: false,
        error: 'Compact state must be exactly 2 digits'
      });
    }

    const deviceOrder = parseInt(compactState[0], 10);
    const stateIndicator = compactState[1];

    if (isNaN(deviceOrder) || deviceOrder < 1 || deviceOrder > 6) {
      return await publishEspCompactResponse(espId, {
        success: false,
        error: 'Invalid device order (must be 1-6)'
      });
    }

    if (stateIndicator !== '0' && stateIndicator !== '1') {
      return await publishEspCompactResponse(espId, {
        success: false,
        error: 'Invalid state indicator (must be 0 or 1)'
      });
    }

    const espMapping = espRoomMappings.get(espId);
    if (!espMapping) {
      return await publishEspCompactResponse(espId, {
        success: false,
        error: 'ESP not authenticated. Please authenticate first.'
      });
    }

    const roomId = espMapping.roomId;

    const device = await Device.findOne({ room: roomId, order: deviceOrder });
    if (!device) {
      return await publishEspCompactResponse(espId, {
        success: false,
        error: `No device found at order ${deviceOrder} in room`
      });
    }

    const newState = stateIndicator === '1' ? 'on' : 'off';
    const normalizedState = normalizeState(newState);

    device.status = normalizedState;
    await device.save();

    const room = await Room.findById(roomId);

    context.io.of('/ws/user').to(`device:${device._id}`).emit('state-updated', {
      deviceId: device._id.toString(),
      state: normalizedState,
      updatedBy: 'esp-compact',
      roomId: device.room.toString(),
      espConnected: room ? room.esp_component_connected : false
    });

    if (device.room) {
      context.io.of('/ws/room-user').to(`room:${device.room}`).emit('room-devices-updated', {
        roomId: device.room.toString(),
        updates: [{ deviceId: device._id.toString(), state: normalizedState }],
        updatedBy: 'esp-compact'
      });
    }

    await publishEspCompactResponse(espId, {
      success: true,
      deviceOrder,
      newState: normalizedState,
      deviceName: device.name,
      deviceId: device._id.toString()
    });

    logger.debug('ESP compact update processed', { espId, device: device.name, deviceOrder, state: normalizedState });
  } catch (error) {
    logger.error('Error handling ESP compact state', { espId, error: error.message });
    await publishEspCompactResponse(espId, {
      success: false,
      error: 'Server error processing compact state'
    });
  }
}

/**
 * Subscribe an ESP to room-specific topics for receiving state updates.
 * @param {string} espId
 * @param {string} roomId
 */
function subscribeEspToRoom(espId, roomId) {
  if (!context.client || !context.client.connected) {
    logger.error('MQTT client not connected (subscribeEspToRoom)');
    return;
  }

  logger.debug('ESP should subscribe to room topics', {
    espId,
    topics: [
      `home-automation/esp/room/${roomId}/state-update`,
      `home-automation/esp/room/${roomId}/bulk-update`,
      `home-automation/esp/room/${roomId}/task-update`
    ]
  });
}

/**
 * Handle the firmware's retained `home-automation/esp/{espId}/status` topic.
 * The LWT is `"offline"` and the topic embeds the room id, so this is the
 * authoritative fallback when the broker presence plugin has no route (for
 * example when the board disconnected before the plugin was deployed).
 * @param {string} espId
 * @param {string} rawMessage
 * @param {object} payload
 */
async function handleEspStatusMessage(espId, rawMessage, payload) {
  try {
    const online = parseEspOnline(rawMessage, payload);
    if (online === null) return;

    const roomId = await resolveRoomIdForEsp(espId);
    if (!roomId) return;

    const room = await Room.findById(roomId).select('_id');
    if (!room) {
      logger.warn('ESP status for unknown room', { espId, roomId });
      return;
    }

    if (online) {
      if (!roomEspConnections.has(roomId)) {
        roomEspConnections.set(roomId, new Set());
      }
      roomEspConnections.get(roomId).add(espId);
      await updateRoomEspStatus(roomId, true);
    } else {
      // The status topic is room-level. If the broker presence plugin still
      // reports a live client for this room, another board may be online; let
      // the plugin's per-client offline event decide.
      const presenceClients = roomPresenceClients.get(roomId);
      if (presenceClients && presenceClients.size > 0) {
        logger.debug('Ignoring room-level ESP offline status while broker presence is online', {
          espId,
          roomId,
          clients: presenceClients.size
        });
        return;
      }

      const connections = roomEspConnections.get(roomId);

      if (connections) {
        connections.delete(espId);
        if (connections.size === 0) {
          roomEspConnections.delete(roomId);
          await updateRoomEspStatus(roomId, false);
        }
      } else {
        await updateRoomEspStatus(roomId, false);
      }

      espRoomMappings.delete(espId);
    }

    logger.info('ESP status updated via MQTT', { espId, roomId, online });
  } catch (error) {
    logger.error('Error handling ESP status', { espId, error: error.message });
  }
}

/**
 * Handle ESP disconnection cleanup.
 * @param {string} espId
 */
async function handleEspDisconnection(espId) {
  try {
    const roomId = await resolveRoomIdForEsp(espId);
    if (!roomId) return;

    if (roomEspConnections.has(roomId)) {
      roomEspConnections.get(roomId).delete(espId);

      if (roomEspConnections.get(roomId).size === 0) {
        roomEspConnections.delete(roomId);
        await updateRoomEspStatus(roomId, false);
      }
    } else {
      // The API restarted between auth and disconnect, so the in-memory set
      // is empty. The topic still carries the room id; clear the stale flag.
      await updateRoomEspStatus(roomId, false);
    }

    espRoomMappings.delete(espId);

    logger.info('ESP disconnected from room', { espId, roomId });
  } catch (error) {
    logger.error('Error handling ESP disconnection', { espId, error: error.message });
  }
}

module.exports = {
  handleEspAuthMessage,
  handleEspCompactStateMessage,
  handleEspStatusMessage,
  handleEspDisconnection,
  subscribeEspToRoom,
  resolveRoomIdForEsp,
  isEspIdForRoom
};