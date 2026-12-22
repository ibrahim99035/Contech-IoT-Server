/**
 * Rotate server-owned room and/or per-board MQTT credentials.
 *
 * Creator-only. Plaintext credentials are returned once; the database keeps
 * only the room-secret bcrypt hash and the MQTT username/version metadata.
 */

'use strict';

const mongoose = require('mongoose');
const Room = require('../../../models/Room');
const logger = require('../../../config/logger');
const accessService = require('../../../services/accessService');
const { generateRoomSecret, isRoomSecretGenerationEnabled } = require('../../../utils/roomSecret');
const { generateOfflineId } = require('../../../utils/roomOfflineId');
const {
  isMqttProvisioningEnabled,
  generateMqttPassword,
  mqttUsernameForRoom,
  provisionBoard,
  ensureBoardPassword
} = require('../../../services/mqttProvisioning');

function roomEspId(room) {
  return room.esp_id || `esp_${room._id}`;
}

async function rotateRoomSecret(room) {
  const roomSecret = generateRoomSecret();
  room.roomSecretHash = roomSecret;
  room.roomSecretVersion = (room.roomSecretVersion || 1) + 1;
  room.roomSecretRotatedAt = new Date();
  await room.save();
  return roomSecret;
}

async function rotateMqttCredentials(room) {
  const username = room.mqttUsername || mqttUsernameForRoom(room._id.toString());
  const password = generateMqttPassword();
  const provisioning = {
    roomId: room._id.toString(),
    espId: roomEspId(room),
    username,
    password
  };

  if (!room.mqttUsername || room.mqttProvisioningStatus !== 'ready') {
    // First rotation for an existing room, or repair after a failed create.
    await provisionBoard(provisioning);
  } else {
    await ensureBoardPassword(provisioning);
  }

  const now = new Date();
  let persisted = true;
  try {
    room.mqttUsername = username;
    room.mqttCredentialVersion = (room.mqttCredentialVersion || 0) + 1;
    room.mqttProvisioningStatus = 'ready';
    room.mqttProvisionedAt = now;
    room.mqttProvisioningError = undefined;
    await room.save();
  } catch (error) {
    // The broker already accepted the new password. Returning it is safer
    // than leaving the board with credentials the app never received.
    persisted = false;
    logger.error('MQTT credentials rotated but the room record could not be updated', {
      roomId: room._id.toString(),
      error: error.message
    });
  }

  return { username, password, rotatedAt: now, persisted };
}

exports.rotateCredentials = async (req, res) => {
  try {
    const { roomId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(roomId)) {
      return res.status(400).json({ success: false, message: 'Invalid room ID format' });
    }

    const scope = req.body && req.body.scope ? String(req.body.scope) : 'room';
    if (!['room', 'mqtt', 'all'].includes(scope)) {
      return res.status(400).json({
        success: false,
        message: 'Unsupported credential scope. Use "room", "mqtt" or "all".'
      });
    }

    const room = await Room.findById(roomId);
    if (!room) {
      return res.status(404).json({ success: false, message: 'Room not found' });
    }

    const access = req.roomAccess || await accessService.resolveRoomAccess(req.user, room._id);
    if (!access || !accessService.hasPermission(access, accessService.PERMISSIONS.CREDENTIAL_ROTATE)) {
      return res.status(403).json({
        success: false,
        message: 'Permission denied: you cannot rotate credentials for this room.'
      });
    }

    const roomSecretEnabled = isRoomSecretGenerationEnabled();
    const mqttEnabled = isMqttProvisioningEnabled();

    if (scope === 'room' && !roomSecretEnabled) {
      return res.status(503).json({
        success: false,
        message: 'Server-generated room secrets are not enabled.'
      });
    }
    if (scope === 'mqtt' && !mqttEnabled) {
      return res.status(503).json({
        success: false,
        message: 'Per-board MQTT credentials are not enabled.'
      });
    }
    if (scope === 'all' && (!roomSecretEnabled || !mqttEnabled)) {
      return res.status(503).json({
        success: false,
        message: 'Both room secrets and per-board MQTT credentials must be enabled for scope "all".'
      });
    }

    if (!room.offlineId) {
      room.offlineId = generateOfflineId();
      await room.save();
    }

    const boardConfig = { offline_id: room.offlineId };
    const warnings = [];
    let rotatedAt = new Date();

    if (scope === 'room' || scope === 'all') {
      const roomSecret = await rotateRoomSecret(room);
      boardConfig.pwd = roomSecret;
      rotatedAt = room.roomSecretRotatedAt;
    }

    if (scope === 'mqtt' || scope === 'all') {
      try {
        const mqtt = await rotateMqttCredentials(room);
        boardConfig.mqtt_user = mqtt.username;
        boardConfig.mqtt_pass = mqtt.password;
        rotatedAt = mqtt.rotatedAt;
        if (!mqtt.persisted) {
          warnings.push('MQTT credentials were rotated, but the room record could not be updated.');
        }
      } catch (error) {
        logger.error('Error rotating per-board MQTT credentials', {
          roomId: room._id.toString(),
          error: error.message
        });

        // For scope "all" the room secret has already been rotated and is
        // still safe to return. The board can fall back to the shared account
        // while MQTT provisioning is repaired.
        if (scope === 'all' && boardConfig.pwd) {
          return res.status(200).json({
            success: true,
            data: {
              roomId: room._id,
              boardConfig,
              rotatedAt,
              warnings: ['Room secret rotated, but MQTT credentials could not be rotated. The board can use the shared account until retried.']
            },
            message: 'Room secret rotated; MQTT credential rotation failed.'
          });
        }

        return res.status(502).json({
          success: false,
          message: 'Could not rotate MQTT credentials. The previous credentials were left in place.'
        });
      }
    }

    const data = {
      roomId: room._id,
      boardConfig,
      rotatedAt
    };
    if (warnings.length > 0) data.warnings = warnings;

    return res.status(200).json({
      success: true,
      data,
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
