const mongoose = require('mongoose');
const asyncHandler = require('express-async-handler');
const Room = require('../../../models/Room');
const logger = require('../../../config/logger');
const {
  isValidLocalKey,
  assertLocalKeyConfigured,
  encryptLocalKey
} = require('../../../utils/localKey');
const { isEspIdForRoom } = require('../../../mqtt/handlers/espHandler');

/**
 * Save an encrypted local key for a room, bound to its board identity.
 *
 * Authorization is enforced by requireRoomAccess(PERMISSIONS.CREDENTIAL_ROTATE)
 * on the route. The update is conditional on expectedVersion so concurrent
 * writers cannot silently overwrite one another.
 */
exports.setRoomLocalKey = asyncHandler(async (req, res) => {
  const { roomId } = req.params;
  if (!mongoose.Types.ObjectId.isValid(roomId)) {
    return res.status(400).json({
      success: false,
      message: 'Invalid room ID format',
      code: 'INVALID_ID'
    });
  }

  const body = req.body || {};
  const deviceId = body.device_id;
  const lk = body.lk;
  const expectedVersion = body.expectedVersion;

  if (!isValidLocalKey(lk)) {
    return res.status(400).json({
      success: false,
      message: 'lk must be 64 lowercase hexadecimal characters.',
      code: 'INVALID_LOCAL_KEY'
    });
  }
  if (typeof deviceId !== 'string' || !deviceId || deviceId.trim() !== deviceId) {
    return res.status(400).json({
      success: false,
      message: 'device_id must be a non-empty board identifier.',
      code: 'INVALID_DEVICE_ID'
    });
  }
  if (!Number.isInteger(expectedVersion) || expectedVersion < 0) {
    return res.status(400).json({
      success: false,
      message: 'expectedVersion must be a non-negative integer.',
      code: 'INVALID_EXPECTED_VERSION'
    });
  }

  try {
    assertLocalKeyConfigured();
  } catch (error) {
    return res.status(error.statusCode || 503).json({
      success: false,
      message: error.message,
      code: error.code || 'LOCAL_KEY_NOT_CONFIGURED'
    });
  }

  const room = await Room.findById(roomId).select('_id esp_id');
  if (!room) {
    return res.status(404).json({
      success: false,
      message: 'Room not found',
      code: 'NOT_FOUND'
    });
  }

  if (!isEspIdForRoom(deviceId, room)) {
    return res.status(400).json({
      success: false,
      message: 'device_id does not belong to this room.',
      code: 'LOCAL_KEY_DEVICE_MISMATCH'
    });
  }

  let envelope;
  try {
    envelope = encryptLocalKey({
      lk,
      roomId: String(room._id),
      deviceId
    });
  } catch (error) {
    const statusCode = error.statusCode || 500;
    if (statusCode >= 500) {
      logger.error('Failed to encrypt room local key', { roomId: String(room._id) });
    }
    return res.status(statusCode).json({
      success: false,
      message: statusCode >= 500 && !error.statusCode
        ? 'Could not save the local key.'
        : error.message,
      code: error.code || 'LOCAL_KEY_ENCRYPT_FAILED'
    });
  }

  const versionFilter = expectedVersion === 0
    ? { $or: [{ localKeyVersion: 0 }, { localKeyVersion: { $exists: false } }, { localKeyVersion: null }] }
    : { localKeyVersion: expectedVersion };

  const updated = await Room.findOneAndUpdate(
    { _id: room._id, ...versionFilter },
    {
      $set: {
        localKey: envelope,
        localKeyDeviceId: deviceId,
        localKeyUpdatedAt: new Date(),
        localKeyUpdatedBy: req.user._id
      },
      $inc: { localKeyVersion: 1 }
    },
    { new: true }
  ).select('_id localKeyVersion');

  if (!updated) {
    const current = await Room.findById(room._id).select('_id localKeyVersion');
    if (!current) {
      return res.status(404).json({
        success: false,
        message: 'Room not found',
        code: 'NOT_FOUND'
      });
    }
    return res.status(409).json({
      success: false,
      message: 'Local key version conflict. Reload the key and retry.',
      code: 'LOCAL_KEY_VERSION_CONFLICT',
      currentVersion: current.localKeyVersion || 0
    });
  }

  return res.status(200).json({
    success: true,
    message: 'Local key saved',
    data: {
      roomId: String(updated._id),
      device_id: deviceId,
      version: updated.localKeyVersion
    }
  });
});
