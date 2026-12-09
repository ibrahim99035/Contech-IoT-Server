const Room = require('../../../models/Room');
const mongoose = require('mongoose');
const accessService = require('../../../services/accessService');

exports.updateRoomName = async (req, res) => {
  try {
    const roomId = req.params.id;
    const { name } = req.body;

    if (!mongoose.Types.ObjectId.isValid(roomId)) {
      return res.status(400).json({ message: 'Invalid room ID' });
    }

    const room = await Room.findById(roomId);
    if (!room) {
      return res.status(404).json({ message: 'Room not found' });
    }

    const access = req.roomAccess || await accessService.resolveRoomAccess(req.user, room._id);
    if (!access || !accessService.hasPermission(access, accessService.PERMISSIONS.ROOM_MANAGE)) {
      return res.status(403).json({ message: 'You do not have permission to update this room' });
    }

    room.name = name;
    const updatedRoom = await room.save();

    res.json({ message: 'Room name updated successfully', room: updatedRoom });
  } catch (error) {
    res.status(500).json({ message: 'Error updating room name', error: error.message });
  }
};