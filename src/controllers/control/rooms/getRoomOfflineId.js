const mongoose = require('mongoose');
const Room = require('../../../models/Room');
const logger = require('../../../config/logger');
const { generateOfflineId } = require('../../../utils/roomOfflineId');

/**
 * Retrieve a room's stable offline identifier by room ID.
 *
 * Authorization is enforced by requireRoomAccess(PERMISSIONS.UNIT_READ) on the
 * route, so any user with access to the room can read it. The value is not an
 * authentication secret and is intentionally reusable.
 */
exports.getRoomOfflineId = async (req, res) => {
  try {
    const { roomId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(roomId)) {
      return res.status(400).json({ success: false, message: 'Invalid room ID format' });
    }

    let room = await Room.findById(roomId).select('_id offlineId');
    if (!room) {
      return res.status(404).json({ success: false, message: 'Room not found' });
    }

    if (!room.offlineId) {
      // Self-heal older rooms that have not been backfilled yet. The
      // conditional update keeps concurrent first reads on the same value.
      try {
        room = await Room.findOneAndUpdate(
          {
            _id: roomId,
            $or: [
              { offlineId: { $exists: false } },
              { offlineId: null },
              { offlineId: '' }
            ]
          },
          { $set: { offlineId: generateOfflineId() } },
          { new: true }
        );
      } catch (error) {
        if (!error || error.code !== 11000) throw error;
        room = null;
      }

      if (!room || !room.offlineId) {
        room = await Room.findById(roomId).select('_id offlineId');
      }
    }

    if (!room || !room.offlineId) {
      return res.status(404).json({ success: false, message: 'Room not found' });
    }

    return res.status(200).json({
      success: true,
      data: {
        roomId: room._id,
        offlineId: room.offlineId
      }
    });
  } catch (error) {
    logger.error('Error fetching room offline ID:', error);
    return res.status(500).json({
      success: false,
      message: 'An error occurred while fetching the room offline ID.'
    });
  }
};
