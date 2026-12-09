const jwt = require('jsonwebtoken');
const User = require('../../models/User');
const userHandlers = require('../handlers/userHandlers');
const { joinUserDeviceRooms } = require('../utils/deviceRooms');
const { joinUserRooms, emitRoomEspStatuses } = require('../utils/roomUtils');
const accessService = require('../../services/accessService');
const logger = require('../../config/logger');

module.exports = (io) => {
  const userNamespace = io.of('/ws/user');

  // Middleware for User namespace — supports auth.token and query.token
  userNamespace.use(async (socket, next) => {
    const token = socket.handshake.auth?.token || socket.handshake.query?.token;

    if (!token) {
      return next(new Error('Authentication failed: No token provided'));
    }

    try {
      const decoded = jwt.verify(token, process.env.JWT_SECRET);
      const user = await User.findById(decoded.id).select('-password');

      if (!user) {
        return next(new Error('Authentication failed: User not found'));
      }

      if (!user.active) {
        return next(new Error('Authentication failed: Account deactivated'));
      }

      socket.user = user;
      next();
    } catch (error) {
      next(new Error('Authentication failed: Invalid or expired token'));
    }
  });

  // Connection handler
  userNamespace.on('connection', (socket) => {
    logger.info(`WebSocket user connected`, { socketId: socket.id, userId: socket.user._id });

    // Personal room used by task notifications for this user.
    socket.join(`user:${socket.user._id}`);

    // Register event handlers immediately; room joins can finish in background.
    userHandlers.registerHandlers(io, socket);

    // Join device rooms and room channels, then send the current ESP snapshot.
    Promise.all([
      joinUserDeviceRooms(io, socket),
      joinUserRooms(io, socket)
    ]).then(([, rooms]) => {
      emitRoomEspStatuses(socket, rooms);
    }).catch((error) => {
      logger.error('Error initializing user socket rooms', {
        socketId: socket.id,
        error: error.message
      });
    });

    // Handle device ESP status requests
    socket.on('get-device-esp-status', async (data) => {
      try {
        if (!data || !data.deviceId) {
          return socket.emit('error', { message: 'Device ID is required' });
        }

        const Device = require('../../models/Device');

        const device = await Device.findById(data.deviceId).populate('room');
        if (!device) {
          return socket.emit('error', { message: 'Device not found' });
        }

        // Access check through the central authorization layer.
        const access = await accessService.resolveDeviceAccess(socket.user, device._id);
        if (!access ||
          !accessService.hasPermission(access, accessService.PERMISSIONS.UNIT_READ)) {
          return socket.emit('error', { message: 'Access denied to device' });
        }

        socket.emit('device-esp-status-response', {
          deviceId: device._id,
          roomId: device.room?._id,
          roomName: device.room?.name,
          espConnected: device.room ? device.room.esp_component_connected : false,
          timestamp: new Date()
        });

      } catch (error) {
        logger.error('Error getting device ESP status', { error: error.message, socketId: socket.id });
        socket.emit('error', { message: 'Failed to get device ESP status' });
      }
    });

    // Disconnect handler
    socket.on('disconnect', () => {
      logger.info(`WebSocket user disconnected`, { socketId: socket.id, userId: socket.user?._id });
    });
  });
};