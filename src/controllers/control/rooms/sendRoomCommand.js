/**
 * Publish a command to a room's board command topic.
 *
 * The publish goes through the application-layer shared-account guard and the
 * guarded ESP publisher. When the API is still using the shared broker
 * identity, a room that has per-board credentials (ready or failed) is refused
 * with 403 `shared_account_refused`; the refusal is counted persistently.
 */

'use strict';

const mongoose = require('mongoose');
const Room = require('../../../models/Room');
const accessService = require('../../../services/accessService');
const {
  assertRoomPublishAllowed,
  SharedAccountRefused
} = require('../../../services/sharedAccountGuard');
const { publishRoomCommand } = require('../../../mqtt/publishers/espPublisher');
const logger = require('../../../config/logger');

function sendSharedAccountRefused(res, roomId, error) {
  return res.status(403).json({
    success: false,
    message: error.message || 'The shared MQTT account cannot command a room with per-board credentials.',
    code: error.code || 'SHARED_ACCOUNT_REFUSED',
    error: 'shared_account_refused',
    roomId: String(roomId)
  });
}

exports.sendRoomCommand = async (req, res, next) => {
  try {
    const { roomId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(roomId)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid room ID format',
        code: 'INVALID_ID'
      });
    }

    const room = await Room.findById(roomId);
    if (!room) {
      return res.status(404).json({
        success: false,
        message: 'Room not found',
        code: 'NOT_FOUND'
      });
    }

    const access = req.roomAccess || await accessService.resolveRoomAccess(req.user, room._id);
    if (!access || !accessService.hasPermission(access, accessService.PERMISSIONS.DEVICE_CONTROL)) {
      return res.status(403).json({
        success: false,
        message: 'You do not have permission to command this room',
        code: 'FORBIDDEN'
      });
    }

    try {
      await assertRoomPublishAllowed(room._id);
    } catch (error) {
      if (error instanceof SharedAccountRefused || error.code === 'SHARED_ACCOUNT_REFUSED') {
        return sendSharedAccountRefused(res, room._id, error);
      }
      throw error;
    }

    // A failed provision is kept out of the command path even when the API is
    // already on its own broker identity. The shared-account guard above runs
    // first so a shared publisher still produces the M6 refusal counter.
    if (room.mqttProvisioningStatus === 'failed') {
      return res.status(503).json({
        success: false,
        message: 'MQTT provisioning failed for this board; the room is out of the command path.',
        code: 'PROVISIONING_REFUSED',
        roomId: room._id.toString()
      });
    }

    const payload = req.body && Object.prototype.hasOwnProperty.call(req.body, 'payload')
      ? req.body.payload
      : req.body;

    let published = false;
    try {
      published = await publishRoomCommand(room._id.toString(), payload);
    } catch (error) {
      if (error instanceof SharedAccountRefused || error.code === 'SHARED_ACCOUNT_REFUSED') {
        return sendSharedAccountRefused(res, room._id, error);
      }
      throw error;
    }

    if (!published) {
      return res.status(503).json({
        success: false,
        message: 'MQTT is unavailable; the room command was not published.',
        code: 'MQTT_UNAVAILABLE'
      });
    }

    return res.status(202).json({
      success: true,
      data: {
        published: true,
        roomId: room._id,
        topic: `home-automation/esp/room/${room._id}/cmd`
      }
    });
  } catch (error) {
    logger.error('Error publishing room command', {
      roomId: req.params && req.params.roomId,
      error: error.message
    });
    return next(error);
  }
};
