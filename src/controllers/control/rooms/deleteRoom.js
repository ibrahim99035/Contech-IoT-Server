const Room = require('../../../models/Room');
const Apartment = require('../../../models/Apartment');
const Device = require('../../../models/Device');
const mongoose = require('mongoose');
const logger = require('../../../config/logger');
const accessService = require('../../../services/accessService');
const mqttProvisioning = require('../../../services/mqttProvisioning');

exports.deleteRoom = async (req, res) => {
  const roomId = req.params.id;
  if (!mongoose.Types.ObjectId.isValid(roomId)) {
    return res.status(400).json({ message: 'Invalid room ID' });
  }

  const room = await Room.findById(roomId);
  if (!room) {
    return res.status(404).json({ message: 'Room not found' });
  }

  const access = req.roomAccess || await accessService.resolveRoomAccess(req.user, room._id);
  if (!access || !accessService.hasPermission(access, accessService.PERMISSIONS.ROOM_MANAGE)) {
    return res.status(403).json({ message: 'You do not have permission to delete this room' });
  }

  let session = null;
  try {
    session = await mongoose.startSession();
    await session.withTransaction(async () => {
      await Apartment.findByIdAndUpdate(room.apartment, { $pull: { rooms: roomId } }, { session });
      await Device.deleteMany({ room: roomId }, { session });
      await Room.findByIdAndDelete(roomId, { session });
    });
    session.endSession();
  } catch (error) {
    if (session) session.endSession();
    // Fallback without transaction if standalone Mongo does not support transactions
    await Apartment.findByIdAndUpdate(room.apartment, { $pull: { rooms: roomId } });
    await Device.deleteMany({ room: roomId });
    await Room.findByIdAndDelete(roomId);
  }

  // Best-effort broker cleanup. The room is already gone from the database, so
  // a broker failure must not turn a successful delete into a 500. Remove the
  // board client and role deterministically whenever this room could have had
  // per-board credentials.
  const hadBoardCredentials = Boolean(room.mqttUsername)
    || room.mqttProvisioningStatus !== 'disabled'
    || mqttProvisioning.isMqttProvisioningEnabled();
  if (hadBoardCredentials) {
    try {
      await mqttProvisioning.deprovisionBoard({
        roomId,
        username: room.mqttUsername || mqttProvisioning.mqttUsernameForRoom(roomId)
      });
    } catch (error) {
      logger.warn('Could not remove MQTT credentials for deleted room', {
        roomId,
        error: error.message
      });
    }
  }

  return res.json({ message: 'Room deleted successfully' });
};
