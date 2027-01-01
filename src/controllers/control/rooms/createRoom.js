const Room = require('../../../models/Room');
const Apartment = require('../../../models/Apartment');
const User = require('../../../models/User');
const mongoose = require('mongoose');
const { roomSchema } = require('../../../validation/roomValidation');
const { checkRoomLimits } = require('../../../middleware/checkSubscriptionLimits');
const { generateRoomSecret, isRoomSecretGenerationEnabled } = require('../../../utils/roomSecret');
const accessService = require('../../../services/accessService');
const logger = require('../../../config/logger');
const mqttProvisioning = require('../../../services/mqttProvisioning');

exports.createRoom = async (req, res) => {
  let session = null;
  let useTransaction = false;

  try {
    const { error } = roomSchema.validate(req.body);
    if (error) {
      return res.status(400).json({ 
        success: false, 
        message: error.details[0].message 
      });
    }

    try {
      session = await mongoose.startSession();
      session.startTransaction();
      useTransaction = true;
    } catch (e) {
      session = null;
      useTransaction = false;
    }

    const apartment = await Apartment.findById(req.body.apartment);
    if (!apartment) {
      if (useTransaction && session) {
        await session.abortTransaction();
        session.endSession();
      }
      return res.status(404).json({ 
        success: false, 
        message: 'Apartment not found' 
      });
    }

    const access = req.apartmentAccess ||
      await accessService.resolveApartmentAccess(req.user, apartment._id);
    if (!access || !accessService.hasPermission(access, accessService.PERMISSIONS.ROOM_MANAGE)) {
      if (useTransaction && session) {
        await session.abortTransaction();
        session.endSession();
      }
      return res.status(403).json({ 
        success: false, 
        message: 'You do not have permission to create rooms in this apartment' 
      });
    }

    const secretGenerationEnabled = isRoomSecretGenerationEnabled();
    const roomSecret = secretGenerationEnabled ? generateRoomSecret() : null;
    const legacyRoomPassword = typeof req.body.roomPassword === 'string' && req.body.roomPassword
      ? req.body.roomPassword
      : null;

    const roomData = { 
      ...req.body, 
      creator: req.user._id,
      users: [req.user._id],
      type: req.body.type || 'other',
    };

    // Never trust these fields from the request body. The server owns the new
    // room secret; a client-supplied legacy password is kept only so an old
    // board can continue to authenticate during the transition.
    delete roomData.roomPassword;
    delete roomData.roomSecretHash;
    delete roomData.mqttUsername;
    delete roomData.mqttCredentialVersion;
    delete roomData.mqttProvisioningStatus;
    delete roomData.mqttProvisionedAt;
    delete roomData.mqttProvisioningError;
    delete roomData.mqttAclFingerprint;
    delete roomData.localKey;
    delete roomData.localKeyDeviceId;
    delete roomData.localKeyVersion;
    delete roomData.localKeyUpdatedAt;
    delete roomData.localKeyUpdatedBy;

    if (roomSecret) {
      roomData.roomSecretHash = roomSecret;
    }
    if (legacyRoomPassword) {
      roomData.roomPassword = legacyRoomPassword;
    }

    let roomIdCreated;
    if (useTransaction && session) {
      try {
        const room = await Room.create([roomData], { session });
        await Apartment.findByIdAndUpdate(
          req.body.apartment, 
          { $push: { rooms: room[0]._id } }, 
          { session }
        );
        await session.commitTransaction();
        session.endSession();
        roomIdCreated = room[0]._id;
      } catch (txError) {
        if (session.inTransaction()) await session.abortTransaction();
        session.endSession();
        const room = await Room.create(roomData);
        await Apartment.findByIdAndUpdate(req.body.apartment, { $push: { rooms: room._id } });
        roomIdCreated = room._id;
      }
    } else {
      const room = await Room.create(roomData);
      await Apartment.findByIdAndUpdate(req.body.apartment, { $push: { rooms: room._id } });
      roomIdCreated = room._id;
    }

    // Per-board MQTT credentials are mandatory. There is no shared-account
    // fallback: a provisioning failure marks the room failed and refuses the
    // request with 503 and no credentials.
    const mqttUsername = mqttProvisioning.mqttUsernameForRoom(roomIdCreated.toString());
    const mqttPassword = mqttProvisioning.generateMqttPassword();
    const createdRoom = await Room.findById(roomIdCreated);
    let mqttCredentials = null;

    try {
      const provisioned = await mqttProvisioning.provisionBoard({
        roomId: roomIdCreated.toString(),
        espId: createdRoom.esp_id,
        username: mqttUsername,
        password: mqttPassword
      });

      createdRoom.mqttUsername = mqttUsername;
      createdRoom.mqttCredentialVersion = (createdRoom.mqttCredentialVersion || 0) + 1;
      createdRoom.mqttProvisioningStatus = 'ready';
      createdRoom.mqttProvisionedAt = new Date();
      createdRoom.mqttProvisioningError = undefined;
      createdRoom.mqttAclFingerprint = (provisioned && provisioned.fingerprint)
        || mqttProvisioning.boardAclFingerprint(roomIdCreated.toString(), createdRoom.esp_id);
      await createdRoom.save();
      mqttCredentials = { mqtt_user: mqttUsername, mqtt_pass: mqttPassword };
    } catch (provisionError) {
      logger.error('Per-board MQTT provisioning refused for new room', {
        roomId: roomIdCreated.toString(),
        error: provisionError.message
      });
      // Rollback is performed inside provisionBoard before refusing. Make a
      // best-effort cleanup call for the case where persistence failed after a
      // successful broker apply, so no orphan client/role remains.
      if (!(provisionError instanceof mqttProvisioning.ProvisioningRefused)) {
        try {
          await mqttProvisioning.deprovisionBoard({
            roomId: roomIdCreated.toString(),
            username: mqttUsername
          });
        } catch (cleanupError) {
          logger.warn('Could not clean up partial MQTT provisioning', {
            roomId: roomIdCreated.toString(),
            error: cleanupError.message
          });
        }
      }
      try {
        const failedRoom = await Room.findById(roomIdCreated);
        if (failedRoom) {
          failedRoom.mqttUsername = mqttUsername;
          failedRoom.mqttProvisioningStatus = 'failed';
          failedRoom.mqttProvisioningError = String(provisionError.message || provisionError).slice(0, 500);
          failedRoom.mqttAclFingerprint = undefined;
          await failedRoom.save();
        }
      } catch (saveError) {
        logger.error('Failed to record MQTT provisioning failure', {
          roomId: roomIdCreated.toString(),
          error: saveError.message
        });
      }
      return res.status(503).json({
        success: false,
        message: 'MQTT provisioning refused for this board.',
        code: 'PROVISIONING_REFUSED'
      });
    }

    const populatedRoom = await Room.findById(roomIdCreated)
      .populate('users', 'name email')
      .populate('creator', 'name email');

    // Never echo the full Room document: it contains credential hashes. The
    // boardConfig block is the only place plaintext credentials are returned.
    const room = populatedRoom.toObject();
    delete room.roomPassword;
    delete room.roomSecretHash;
    delete room.mqttProvisioningError;
    delete room.mqttAclFingerprint;
    delete room.localKey;
    delete room.localKeyDeviceId;
    delete room.localKeyVersion;
    delete room.localKeyUpdatedAt;
    delete room.localKeyUpdatedBy;
    room.espId = populatedRoom.esp_id;

    const boardConfig = {};
    if (roomSecret) boardConfig.pwd = roomSecret;
    if (mqttCredentials) {
      boardConfig.mqtt_user = mqttCredentials.mqtt_user;
      boardConfig.mqtt_pass = mqttCredentials.mqtt_pass;
    }

    const data = { room };
    if (Object.keys(boardConfig).length > 0) {
      data.boardConfig = boardConfig;
    }

    return res.status(201).json({
      success: true,
      data,
      message: 'Room created successfully'
    });

  } catch (error) {
    if (session && session.inTransaction()) {
      await session.abortTransaction();
      session.endSession();
    }
    
    // A missing apartment / no active subscription is a business-rule refusal,
    // not a server fault: report the status the limiter attached instead of
    // masking it as a 500.
    return res.status(error.statusCode || 500).json({ 
      success: false,
      message: error.message || 'An error occurred while creating the room'
    });
  }
};