const { getUserDevices } = require('./roomUtils');
const logger = require('../../config/logger');

async function joinUserDeviceRooms(io, socket) {
  try {
    const devices = await getUserDevices(socket.user);

    devices.forEach(device => {
      socket.join(`device:${device._id}`);
    });

    logger.info(`User ${socket.user.name} joined ${devices.length} device rooms`);
    return devices;
  } catch (error) {
    logger.error('Error joining device rooms:', error);
    return [];
  }
}

module.exports = {
  joinUserDeviceRooms
};
