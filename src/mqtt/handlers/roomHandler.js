/**
 * Room MQTT message handlers + ESP connection-status updates.
 * @module mqtt/handlers/roomHandler
 */

const { context } = require('../context');
const Device = require('../../models/Device');
const Room = require('../../models/Room');
const { normalizeState } = require('../../websockets/utils/stateUtils');
const { publishEspRoomStateUpdate } = require('../publishers/espPublisher');
const { isOwnEcho } = require('../echoGuard');
const logger = require('../../config/logger');

/**
 * Handle a bulk room state update message.
 * @param {string} roomId
 * @param {object} payload
 */
async function handleRoomStateMessage(roomId, payload) {
  try {
    if (isOwnEcho(payload)) {
      logger.debug('Ignoring server-originated room state echo', { roomId });
      return;
    }

    if (!payload.updates || !Array.isArray(payload.updates)) {
      logger.warn('Invalid room state update format', { roomId });
      return;
    }

    const updatedDevices = [];

    for (const update of payload.updates) {
      if (!update.deviceId || update.state === undefined) {
        continue;
      }

      try {
        const device = await Device.findOne({ _id: update.deviceId, room: roomId });
        if (!device) {
          continue;
        }

        const newState = normalizeState(update.state);
        device.status = newState;
        await device.save();

        updatedDevices.push({
          deviceId: device._id,
          state: newState,
          order: device.order
        });
      } catch (deviceError) {
        logger.error('Error updating device in room state message', {
          deviceId: update.deviceId,
          error: deviceError.message
        });
      }
    }

    if (updatedDevices.length > 0) {
      updatedDevices.forEach((device) => {
        context.io.of('/ws/user').to(`device:${device.deviceId}`).emit('state-updated', {
          deviceId: device.deviceId,
          state: device.state,
          updatedBy: 'mqtt'
        });
      });

      context.io.of('/ws/room-user').to(`room:${roomId}`).emit('room-devices-updated', {
        roomId,
        updates: updatedDevices.map((d) => ({ deviceId: d.deviceId, state: d.state })),
        updatedBy: 'mqtt'
      });

      await publishEspRoomStateUpdate(roomId, updatedDevices);
    }

    logger.debug('Updated devices in room via MQTT', { roomId, count: updatedDevices.length });
  } catch (error) {
    logger.error('Error handling room state message', { roomId, error: error.message });
  }
}

/**
 * Update a room's ESP connection status and notify users.
 * @param {string} roomId
 * @param {boolean} isConnected
 */
async function updateRoomEspStatus(roomId, isConnected) {
  const nextStatus = Boolean(isConnected);

  try {
    // Both the ESP auth/disconnect topics and the broker presence plugin can
    // report the same transition. Update atomically only when the stored value
    // actually changes, so a duplicate report does not produce a duplicate
    // socket event.
    const room = await Room.findOneAndUpdate(
      { _id: roomId, esp_component_connected: { $ne: nextStatus } },
      { $set: { esp_component_connected: nextStatus } },
      { new: true }
    );

    if (!room) {
      const exists = await Room.exists({ _id: roomId });
      if (!exists) {
        logger.warn('Cannot update ESP status for unknown room', { roomId });
      } else {
        logger.debug('Room ESP status already up to date', { roomId, isConnected: nextStatus });
      }
      return;
    }

    if (context.io) {
      const payload = {
        roomId,
        espConnected: nextStatus,
        timestamp: new Date()
      };

      // Keep the existing room namespace contract and also notify /ws/user,
      // which is the namespace used by the main app socket.
      context.io.of('/ws/room-user').to(`room:${roomId}`).emit('room-esp-status-updated', payload);
      context.io.of('/ws/user').to(`room:${roomId}`).emit('room-esp-status-updated', payload);
    }

    logger.debug('Room ESP connection status updated', { roomId, isConnected: nextStatus });
  } catch (error) {
    logger.error('Error updating room ESP status', { roomId, error: error.message });
  }
}

module.exports = { handleRoomStateMessage, updateRoomEspStatus };