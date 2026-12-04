/**
 * Rotate the server-generated room secret.
 *
 * Creator-only. The plaintext is returned once; the database keeps only the
 * bcrypt hash through the Room pre-save hook.
 */

'use strict';

const mongoose = require('mongoose');
const Room = require('../../../models/Room');
const logger = require('../../../config/logger');
const { generateRoomSecret, isRoomSecretGenerationEnabled } = require('../../../utils/roomSecret');

exports.rotateCredentials = async (req, res) => {
  try {
    if (!isRoomSecretGenerationEnabled()) {
      return res.status(503).json({
        success: false,
        message: 'Server-generated room secrets are not enabled.'
      });
    }

    const { roomId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(roomId)) {
      return res.status(400).json({ success: false, message: 'Invalid room ID format' });
    }

    const scope = req.body && req.body.scope ? String(req.body.scope) : 'room';
    if (!['room', 'all'].includes(scope)) {
      return res.status(400).json({
        success: false,
        message: 'Unsupported credential scope. Use "room" or "all".'
      });
    }

    const room = await Room.findById(roomId);
    if (!room) {
      return res.status(404).json({ success: false, message: 'Room not found' });
    }

    if (room.creator.toString() !== req.user._id.toString()) {
      return res.status(403).json({
        success: false,
        message: 'Permission denied: Only the room creator can rotate credentials.'
      });
    }

    const roomSecret = generateRoomSecret();
    room.roomPassword = roomSecret;
    room.roomSecretVersion = (room.roomSecretVersion || 1) + 1;
    room.roomSecretRotatedAt = new Date();
    await room.save();

    return res.status(200).json({
      success: true,
      data: {
        roomId: room._id,
        boardConfig: { pwd: roomSecret },
        rotatedAt: room.roomSecretRotatedAt
      },
      message: 'Room credentials rotated successfully.'
    });
  } catch (error) {
    logger.error('Error rotating room credentials:', error);
    return res.status(500).json({
      success: false,
      message: 'An error occurred while rotating room credentials.',
      error: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
};
