const mqttBroker = require('../../mqtt/mqtt-broker');
const { normalizeState } = require('../utils/stateUtils');
const Device = require('../../models/Device');
const Room = require('../../models/Room');
const accessService = require('../../services/accessService');
const logger = require('../../config/logger');

/**
 * Register handlers for MQTT-related actions
 * @param {Object} io - Socket.IO instance
 * @param {Object} socket - Socket instance with user property
 */
function registerHandlers(io, socket) {
  // Handle device state update request via MQTT
  socket.on('update-state-mqtt', async (data) => {
    try {
      if (!data.deviceId) {
        return socket.emit('error', { message: 'Device ID is required' });
      }
      
      const device = await Device.findById(data.deviceId);
      
      if (!device) {
        return socket.emit('error', { message: 'Device not found' });
      }
      
      // Access check through the central authorization layer.
      const access = await accessService.resolveDeviceAccess(socket.user, device._id);
      if (!access ||
        !accessService.hasPermission(access, accessService.PERMISSIONS.DEVICE_CONTROL)) {
        return socket.emit('error', { message: 'Access denied to the device' });
      }
      
      // Normalize state
      const newState = normalizeState(data.state);
      
      // Publish to MQTT. This path intentionally relies on the server's own
      // subscription to apply the DB/Socket.IO/ESP fan-out, so do not publish
      // the ESP command here (that would duplicate the echo's fan-out).
      await mqttBroker.publishDeviceState(device._id, newState, {
        updatedBy: 'user',
        userId: socket.user._id.toString(),
        publishEsp: false
      });
      
      // Respond to the client
      socket.emit('mqtt-state-update-sent', {
        deviceId: device._id,
        state: newState
      });
      
      logger.info(`MQTT state update request sent for device ${device.name} by user ${socket.user.name}`);
    } catch (error) {
      logger.error('Error updating device state via MQTT:', error);
      socket.emit('error', { message: 'Failed to update device state via MQTT', error: error.message });
    }
  });

  // Handle bulk update of device states in a room via MQTT
  socket.on('update-room-devices-mqtt', async (data) => {
    try {
      if (!data || !data.roomId || !data.updates || !Array.isArray(data.updates)) {
        return socket.emit('error', { message: 'Invalid request format' });
      }
      
      // Find the room and check access
      const room = await Room.findById(data.roomId);
      
      if (!room) {
        return socket.emit('error', { message: 'Room not found' });
      }
      
      // Check user access through the central authorization layer.
      const roomAccess = await accessService.resolveRoomAccess(socket.user, room._id);
      if (!roomAccess ||
        !accessService.hasPermission(roomAccess, accessService.PERMISSIONS.DEVICE_CONTROL)) {
        return socket.emit('error', { message: 'Access denied to this room' });
      }
      const canControlAll = accessService.hasPermission(
        roomAccess,
        accessService.PERMISSIONS.DEVICE_CONTROL_ALL
      );
      
      // Validate updates
      const validUpdates = [];
      for (const update of data.updates) {
        if (!update.deviceId || update.state === undefined) continue;
        
        // Check if device exists and is in the room
        const device = await Device.findOne({
          _id: update.deviceId,
          room: room._id
        });
        
        if (!device) continue;
        
        // Check user access to the device.
        if (!canControlAll) {
          const deviceAccess = await accessService.resolveDeviceAccess(socket.user, device._id);
          if (!deviceAccess ||
            !accessService.hasPermission(deviceAccess, accessService.PERMISSIONS.DEVICE_CONTROL)) {
            continue;
          }
        }
        
        validUpdates.push({
          deviceId: device._id,
          state: normalizeState(update.state)
        });
      }
      
      if (validUpdates.length === 0) {
        return socket.emit('error', { message: 'No valid device updates found' });
      }
      
      // Publish to MQTT. Persistence and ESP fan-out happen when the server
      // consumes this publish, so skip the direct ESP publish here.
      await mqttBroker.publishRoomState(room._id, validUpdates, {
        updatedBy: 'user',
        userId: socket.user._id.toString(),
        publishEsp: false
      });
      
      // Respond to the client
      socket.emit('mqtt-room-update-sent', {
        roomId: room._id,
        updatesCount: validUpdates.length
      });
      
      logger.info(`MQTT room state update request sent for room ${room.name} with ${validUpdates.length} devices by user ${socket.user.name}`);
    } catch (error) {
      logger.error('Error updating room devices via MQTT:', error);
      socket.emit('error', { message: 'Failed to update room devices via MQTT', error: error.message });
    }
  });
}

module.exports = {
  registerHandlers
};