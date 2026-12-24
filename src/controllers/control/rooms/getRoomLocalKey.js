const mongoose = require('mongoose');
const asyncHandler = require('express-async-handler');
const Room = require('../../../models/Room');
const logger = require('../../../config/logger');
const {
  assertLocalKeyReadable,
  decryptLocalKey
} = require('../../../utils/localKey');
const { isEspIdForRoom } = require('../../../mqtt/handlers/espHandler');

/**
 * Retrieve and decrypt a room's local key.
 *
 * Authorization is enforced by requireRoomAccess(PERMISSIONS.DEVICE_CONTROL)
 * on the route so residents keep local control while viewers remain excluded.
 * Responses are explicitly non-cacheable and never include the stored
 * ciphertext or encryption key.
 */
exports.getRoomLocalKey = asyncHandler(async (req, res) => {
  res.setHeader('Cache-Control', 'no-store, max-age=0');
  res.setHeader('Pragma', 'no-cache');

  const { roomId } = req.params;
  if (!mongoose.Types.ObjectId.isValid(roomId)) {
    return res.status(400).json({
      success: false,
      message: 'Invalid room ID format',
      code: 'INVALID_ID'
    });
  }

  try {
    assertLocalKeyReadable();
  } catch (error) {
    return res.status(error.statusCode || 503).json({
      success: false,
      message: error.message,
      code: error.code || 'LOCAL_KEY_NOT_CONFIGURED'
    });
  }

  const room = await Room.findById(roomId)
    .select('_id esp_id localKey localKeyDeviceId localKeyVersion');
  if (!room) {
    return res.status(404).json({
      success: false,
      message: 'Room not found',
      code: 'NOT_FOUND'
    });
  }

  if (!room.localKey || !room.localKeyDeviceId) {
    return res.status(404).json({
      success: false,
      message: 'Local key not found for this room.',
      code: 'LOCAL_KEY_NOT_FOUND'
    });
  }

  if (!isEspIdForRoom(room.localKeyDeviceId, room)) {
    return res.status(409).json({
      success: false,
      message: 'The stored local key is bound to a different board for this room.',
      code: 'LOCAL_KEY_DEVICE_MISMATCH'
    });
  }

  try {
    const lk = decryptLocalKey({
      envelope: room.localKey,
      roomId: String(room._id),
      deviceId: room.localKeyDeviceId
    });

    return res.status(200).json({
      success: true,
      data: {
        roomId: String(room._id),
        device_id: room.localKeyDeviceId,
        lk,
        version: room.localKeyVersion
      }
    });
  } catch (error) {
    const statusCode = error.statusCode || 500;
    logger.error('Failed to decrypt room local key', {
      roomId: String(room._id),
      code: error.code || 'LOCAL_KEY_DECRYPT_FAILED'
    });
    return res.status(statusCode).json({
      success: false,
      message: error.statusCode
        ? error.message
        : 'Could not decrypt the stored local key.',
      code: error.code || 'LOCAL_KEY_DECRYPT_FAILED'
    });
  }
});
