// websockets/handlers/roomUserHandlers.js
const Device = require('../../models/Device');
const Room = require('../../models/Room');
const { normalizeState } = require('../utils/stateUtils');
const { getUserRooms, getUserDevices } = require('../utils/roomUtils');
const accessService = require('../../services/accessService');
const mqttBroker = require('../../mqtt/mqtt-broker');
const logger = require('../../config/logger');

function registerHandlers(io, socket) {
  // Handle fetch room details with devices
  socket.on('fetch-room', async (data) => {
    try {
      if (!data || !data.roomId) {
        return socket.emit('error', { message: 'Room ID is required' });
      }

      const room = await Room.findById(data.roomId);
      if (!room) {
        return socket.emit('error', { message: 'Room not found' });
      }

      const access = await accessService.resolveRoomAccess(socket.user, room._id);
      if (!access) {
        return socket.emit('error', { message: 'Access denied to this room' });
      }

      const canSeeAll = accessService.hasPermission(
        access,
        accessService.PERMISSIONS.DEVICE_CONTROL_ALL
      ) || Boolean(access.orgRole) ||
        ['owner', 'manager', 'viewer'].includes(access.unitRole);

      const deviceFilter = { room: room._id };
      if (!canSeeAll) {
        deviceFilter.$or = [
          { users: socket.user._id },
          { creator: socket.user._id }
        ];
      }
      const devices = await Device.find(deviceFilter);

      socket.emit('room-details', {
        room: {
          id: room._id,
          name: room.name,
          apartment: room.apartment,
          creator: room.creator,
          accessRole: access.roleName,
          espConnected: room.esp_component_connected,
          offlineId: room.offlineId
        },
        devices: devices.map(device => ({
          id: device._id,
          name: device.name,
          type: device.type,
          status: device.status,
          creator: device.creator
        }))
      });

      logger.info(`User ${socket.user.name} fetched room ${room.name} with ${devices.length} devices`);
    } catch (error) {
      logger.error('Error fetching room details:', error);
      socket.emit('error', { message: 'Failed to fetch room details', error: error.message });
    }
  });

  // Handle bulk update of device states in a room
  socket.on('update-room-devices', async (data) => {
    try {
      if (!data || !data.roomId || !data.updates || !Array.isArray(data.updates)) {
        return socket.emit('error', { message: 'Invalid request format' });
      }

      const room = await Room.findById(data.roomId);
      if (!room) {
        return socket.emit('error', { message: 'Room not found' });
      }

      const roomAccess = await accessService.resolveRoomAccess(socket.user, room._id);
      if (!roomAccess ||
        !accessService.hasPermission(roomAccess, accessService.PERMISSIONS.DEVICE_CONTROL)) {
        return socket.emit('error', { message: 'Access denied to this room' });
      }

      const canControlAll = accessService.hasPermission(
        roomAccess,
        accessService.PERMISSIONS.DEVICE_CONTROL_ALL
      );

      const results = [];
      const updatedDevices = [];

      for (const update of data.updates) {
        if (!update.deviceId || update.state === undefined) {
          results.push({ deviceId: update.deviceId, success: false, message: 'Missing deviceId or state' });
          continue;
        }

        try {
          const device = await Device.findOne({
            _id: update.deviceId,
            room: room._id
          });

          if (!device) {
            results.push({ deviceId: update.deviceId, success: false, message: 'Device not found or not in this room' });
            continue;
          }

          if (!canControlAll) {
            const deviceAccess = await accessService.resolveDeviceAccess(socket.user, device._id);
            if (!deviceAccess ||
              !accessService.hasPermission(deviceAccess, accessService.PERMISSIONS.DEVICE_CONTROL)) {
              results.push({ deviceId: update.deviceId, success: false, message: 'Access denied to this device' });
              continue;
            }
          }

          const newState = normalizeState(update.state);
          device.status = newState;
          await device.save();

          updatedDevices.push({
            deviceId: device._id,
            state: newState
          });

          results.push({ deviceId: update.deviceId, success: true, state: newState });
        } catch (deviceError) {
          results.push({ deviceId: update.deviceId, success: false, message: deviceError.message });
        }
      }

      if (updatedDevices.length > 0) {
        updatedDevices.forEach(device => {
          io.of('/ws/device').to(`device:${device.deviceId}`).emit('state-update', {
            state: device.state,
            updatedBy: 'user',
            userId: socket.user._id
          });

          io.of('/ws/user').to(`device:${device.deviceId}`).emit('state-updated', {
            deviceId: device.deviceId,
            state: device.state,
            updatedBy: 'user',
            userId: socket.user._id
          });
        });

        io.of('/ws/room-user').to(`room:${room._id}`).emit('room-devices-updated', {
          roomId: room._id,
          updates: updatedDevices,
          updatedBy: 'user',
          userId: socket.user._id
        });

        io.of('/ws/room-esp').to(`room:${room._id}`).emit('room-state-changed', {
          roomId: room._id,
          updates: updatedDevices
        });

        mqttBroker.publishRoomState(room._id, updatedDevices, {
          updatedBy: 'user',
          userId: socket.user._id.toString(),
          suppressEcho: true
        });
      }

      socket.emit('room-update-results', { results });
      logger.info(`User ${socket.user.name} updated ${updatedDevices.length} devices in room ${room.name}`);
    } catch (error) {
      logger.error('Error updating room devices:', error);
      socket.emit('error', { message: 'Failed to update room devices', error: error.message });
    }
  });

  // Get user's rooms with devices
  socket.on('fetch-user-rooms', async () => {
    try {
      const rooms = await getUserRooms(socket.user);
      const devices = await getUserDevices(socket.user);
      const devicesByRoom = new Map();
      for (const device of devices) {
        const key = String(device.room);
        if (!devicesByRoom.has(key)) devicesByRoom.set(key, []);
        devicesByRoom.get(key).push(device);
      }

      const roomsWithDevices = rooms.map((room) => {
        const roomDevices = devicesByRoom.get(String(room._id)) || [];
        return {
          room: {
            id: room._id,
            name: room.name,
            apartment: room.apartment,
            creator: room.creator,
            espConnected: room.esp_component_connected,
            offlineId: room.offlineId
          },
          devices: roomDevices.map(device => ({
            id: device._id,
            name: device.name,
            type: device.type,
            status: device.status,
            creator: device.creator
          }))
        };
      });

      socket.emit('user-rooms', { rooms: roomsWithDevices });
      logger.info(`User ${socket.user.name} fetched ${rooms.length} rooms`);
    } catch (error) {
      logger.error('Error fetching user rooms:', error);
      socket.emit('error', { message: 'Failed to fetch user rooms', error: error.message });
    }
  });
}

module.exports = {
  registerHandlers
};
