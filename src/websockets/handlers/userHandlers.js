const Device = require('../../models/Device');
const { normalizeState } = require('../utils/stateUtils');
const mqttBroker = require('../../mqtt/mqtt-broker');
const mqttHandlers = require('./mqttHandlers');
const accessService = require('../../services/accessService');
const logger = require('../../config/logger');

function registerHandlers(io, socket) {
  // Handle state updates from the user
  socket.on('update-state', async (data) => {
    try {
      if (!data.deviceId) {
        return socket.emit('error', { message: 'Device ID is required' });
      }
      
      const device = await Device.findById(data.deviceId).populate('room');
      
      if (!device) {
        return socket.emit('error', { message: 'Device not found' });
      }
      
      const access = await accessService.resolveDeviceAccess(socket.user, device._id);
      if (!access ||
        !accessService.hasPermission(access, accessService.PERMISSIONS.DEVICE_CONTROL)) {
        return socket.emit('error', { message: 'Access denied to the device' });
      }
      
      const newState = normalizeState(data.state);
      device.status = newState;
      await device.save();
      
      io.of('/ws/device').to(`device:${device._id}`).emit('state-update', { 
        deviceId: device._id, 
        state: newState,
        updatedBy: 'user',
        userId: socket.user._id
      });
      
      await mqttBroker.publishDeviceState(device._id, newState, {
        updatedBy: 'user',
        userId: socket.user._id.toString(),
        suppressEcho: true
      });
      
      // ✅ FIX: Get real-time ESP status from memory, not database
      const roomId = device.room._id.toString();
      const actualEspStatus = mqttBroker.roomEspConnections.has(roomId) && 
                            mqttBroker.roomEspConnections.get(roomId).size > 0;
      
      io.of('/ws/user').to(`device:${device._id}`).emit('state-updated', { 
        deviceId: device._id.toString(), 
        state: newState,
        updatedBy: 'user',
        userId: socket.user._id.toString(),
        roomId: roomId,  
        espConnected: actualEspStatus
      });

      const updates = [{ deviceId: device._id, state: newState }];
      io.of('/ws/room-user').to(`room:${roomId}`).emit('room-devices-updated', {
        roomId,
        updates,
        updatedBy: 'user',
        userId: socket.user._id.toString()
      });
      io.of('/ws/room-esp').to(`room:${roomId}`).emit('room-state-changed', {
        roomId,
        updates
      });
      
      logger.info(`Device ${device.name} updated to ${newState}, ESP: ${actualEspStatus}`);
    } catch (error) {
      logger.error('Error updating device state:', error);
      socket.emit('error', { message: 'Failed to update device state', error: error.message });
    }
  });
  
  // Register MQTT specific handlers
  mqttHandlers.registerHandlers(io, socket);

  // - Handle device info requests with ESP status:
  socket.on('get-device-info', async (data) => {
    try {
      if (!data || !data.deviceId) {
        return socket.emit('error', { message: 'Device ID is required' });
      }
      
      const Room = require('../../models/Room');
      const device = await Device.findById(data.deviceId).populate('room');
      
      if (!device) {
        return socket.emit('error', { message: 'Device not found' });
      }
      
      const access = await accessService.resolveDeviceAccess(socket.user, device._id);
      if (!access ||
        !accessService.hasPermission(access, accessService.PERMISSIONS.UNIT_READ)) {
        return socket.emit('error', { message: 'Access denied to device' });
      }
      
      const roomId = device.room._id.toString();
      const actualEspStatus = mqttBroker.roomEspConnections.has(roomId) && 
                            mqttBroker.roomEspConnections.get(roomId).size > 0;
      
      socket.emit('device-info', {
        device: {
          id: device._id,
          name: device.name,
          type: device.type,
          status: device.status,
          room: {
            id: device.room._id,
            name: device.room.name,
            espConnected: actualEspStatus
          }
        }
      });
      
    } catch (error) {
      logger.error('Error getting device info:', error);
      socket.emit('error', { message: 'Failed to get device info' });
    }
  });
}

module.exports = {
  registerHandlers
};