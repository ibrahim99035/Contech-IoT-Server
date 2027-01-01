/**
 * Rotate server-owned room and/or per-board MQTT credentials.
 *
 * Creator-only. Plaintext credentials are returned once; the database keeps
 * only the room-secret bcrypt hash and the MQTT username/version metadata.
 * MQTT rotation is fail-closed: there is no shared-account fallback.
 */

'use strict';

const mongoose = require('mongoose');
const Room = require('../../../models/Room');
const logger = require('../../../config/logger');
const accessService = require('../../../services/accessService');
const { generateRoomSecret, isRoomSecretGenerationEnabled } = require('../../../utils/roomSecret');
const mqttProvisioning = require('../../../services/mqttProvisioning');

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
  const roomId = room._id.toString();
  const espId = roomEspId(room);
  const username = room.mqttUsername || mqttProvisioning.mqttUsernameForRoom(roomId);
  const password = mqttProvisioning.generateMqttPassword();

  const rotated = await mqttProvisioning.ensureBoardPassword({
    roomId,
    espId,
    username,
    password
  });

  const now = new Date();
  let persisted = true;
  try {
    room.mqttUsername = username;
    room.mqttCredentialVersion = (room.mqttCredentialVersion || 0) + 1;
    room.mqttProvisioningStatus = 'ready';
    room.mqttProvisionedAt = now;
    room.mqttProvisioningError = undefined;
    room.mqttAclFingerprint = (rotated && rotated.fingerprint)
      || mqttProvisioning.boardAclFingerprint(roomId, espId);
    await room.save();
  } catch (error) {
    // The broker already accepted the new password. Returning it is safer
    // than leaving the board with credentials the app never received.
    persisted = false;
    logger.error('MQTT credentials rotated but the room record could not be updated', {
      roomId,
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

    if (scope === 'room' && !roomSecretEnabled) {
      return res.status(503).json({
        success: false,
        message: 'Server-generated room secrets are not enabled.'
      });
    }
    if ((scope === 'mqtt' || scope === 'all') && !mqttProvisioning.isMqttProvisioningEnabled()) {
      return res.status(503).json({
        success: false,
        message: 'MQTT provisioning refused for this board.',
        code: 'PROVISIONING_REFUSED'
      });
    }
    if (scope === 'all' && !roomSecretEnabled) {
      return res.status(503).json({
        success: false,
        message: 'Both room secrets and per-board MQTT credentials must be enabled for scope "all".'
      });
    }

    const boardConfig = {};
    const warnings = [];
    let rotatedAt = new Date();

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
        if (error && (error.code === 'PROVISIONING_REFUSED' || error.name === 'ProvisioningRefused')) {
          return res.status(503).json({
            success: false,
            message: 'MQTT provisioning refused for this board.',
            code: 'PROVISIONING_REFUSED'
          });
        }
        return res.status(502).json({
          success: false,
          message: 'Could not rotate MQTT credentials. The previous credentials were left in place.',
          code: 'MQTT_PROVISIONING_FAILED'
        });
      }
    }

    if (scope === 'room' || scope === 'all') {
      const roomSecret = await rotateRoomSecret(room);
      boardConfig.pwd = roomSecret;
      if (scope === 'room') rotatedAt = room.roomSecretRotatedAt;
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
