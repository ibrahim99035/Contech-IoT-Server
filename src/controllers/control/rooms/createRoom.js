const Room = require('../../../models/Room');
const Apartment = require('../../../models/Apartment');
const User = require('../../../models/User');
const mongoose = require('mongoose');
const { roomSchema } = require('../../../validation/roomValidation');
const { checkRoomLimits } = require('../../../middleware/checkSubscriptionLimits');
const { generateRoomSecret, isRoomSecretGenerationEnabled } = require('../../../utils/roomSecret');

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

    if (apartment.creator.toString() !== req.user._id.toString()) {
      if (useTransaction && session) {
        await session.abortTransaction();
        session.endSession();
      }
      return res.status(403).json({ 
        success: false, 
        message: 'Only the creator of the apartment can create rooms' 
      });
    }

    const secretGenerationEnabled = isRoomSecretGenerationEnabled();
    const roomSecret = secretGenerationEnabled ? generateRoomSecret() : null;

    const roomData = { 
      ...req.body, 
      creator: req.user._id,
      users: [req.user._id],
      type: req.body.type || 'other',
    };

    if (roomSecret) {
      // The server owns the room secret; ignore any legacy client-supplied
      // value. The pre-save hook hashes this before it reaches MongoDB.
      roomData.roomPassword = roomSecret;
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

    const populatedRoom = await Room.findById(roomIdCreated)
      .populate('users', 'name email')
      .populate('creator', 'name email');

    // Never echo the full Room document: it contains the bcrypt hash. The
    // boardConfig block is the only place a plaintext secret is returned.
    const room = populatedRoom.toObject();
    delete room.roomPassword;
    room.espId = populatedRoom.esp_id;

    const data = { room };
    if (roomSecret) {
      data.boardConfig = { pwd: roomSecret };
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