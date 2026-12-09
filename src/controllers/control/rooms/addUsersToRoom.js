const logger = require('../../../config/logger');
const Room = require('../../../models/Room');
const Apartment = require('../../../models/Apartment');
const ApartmentMembership = require('../../../models/ApartmentMembership');
const User = require('../../../models/User');
const mongoose = require('mongoose');
const accessService = require('../../../services/accessService');
const SubscriptionLimiter = require('../../../utils/subscriptionLimiter');
const { supportsTransactions } = require('../../../utils/transactionSupport');

/**
 * Add users to a room
 * Automatically adds users to parent apartment if they're not already members
 * 
 * @async
 * @function addUsersToRoom
 * @param {Object} req - Express request object
 * @param {Object} req.params - Route parameters
 * @param {string} req.params.id - Room ID
 * @param {Object} req.body - Request body
 * @param {Array} req.body.userIds - Array of user IDs to add to room
 * @param {Object} req.user - Authenticated user information
 * @param {Object} res - Express response object
 * @returns {Object} JSON response with details about added users
 */
exports.addUsersToRoom = async (req, res) => {
  let session = null;

  const rollback = async () => {
    if (!session) return;
    try {
      if (session.inTransaction()) await session.abortTransaction();
    } finally {
      session.endSession();
    }
  };

  const commit = async () => {
    if (!session) return;
    try {
      await session.commitTransaction();
    } finally {
      session.endSession();
    }
  };

  try {
    // Standalone MongoDB does not support multi-document transactions. Only use
    // a session when the deployment is a replica set / sharded cluster;
    // otherwise write without a session so local development and tests keep
    // working instead of failing with IllegalOperation.
    const useTransactions = await supportsTransactions();
    if (useTransactions) {
      try {
        session = await mongoose.startSession();
        await session.startTransaction();
      } catch (txError) {
        try { session.endSession(); } catch (e) { /* ignore */ }
        session = null;
      }
    }

    const roomId = req.params.id;
    let { userIds } = req.body;
    
    // Validate room ID
    if (!mongoose.Types.ObjectId.isValid(roomId)) {
      await rollback();
      return res.status(400).json({
        success: false,
        message: 'Invalid room ID format',
        data: null
      });
    }
    
    // Validate userIds input
    if (!userIds || !Array.isArray(userIds) || userIds.length === 0) {
      await rollback();
      return res.status(400).json({
        success: false,
        message: 'userIds must be a non-empty array',
        data: null
      });
    }
    
    // Filter valid ObjectIds and remove duplicates
    const validUserIds = [...new Set(
      userIds.filter(id => mongoose.Types.ObjectId.isValid(id))
    )];
    
    // Check if any valid userIds remain after filtering
    if (validUserIds.length === 0) {
      await rollback();
      return res.status(400).json({
        success: false,
        message: 'No valid user IDs provided',
        data: null
      });
    }
    
    // Find room with session
    const room = await Room.findById(roomId).session(session);
    if (!room) {
      await rollback();
      return res.status(404).json({
        success: false,
        message: 'Room not found',
        data: null
      });
    }
    
    // Check permission through the central access layer. This lets an
    // organization manager manage rooms they did not personally create.
    const access = req.roomAccess || await accessService.resolveRoomAccess(req.user, room._id);
    if (!access || !accessService.hasPermission(access, accessService.PERMISSIONS.RESIDENT_MANAGE)) {
      await rollback();
      return res.status(403).json({
        success: false,
        message: 'Permission denied: you cannot add users to this room',
        data: null
      });
    }
    
    // Fetch the apartment
    const apartment = await Apartment.findById(room.apartment).session(session);
    if (!apartment) {
      await rollback();
      return res.status(404).json({
        success: false,
        message: 'Associated apartment not found',
        data: null
      });
    }

    // Check if all users exist
    const existingUsers = await User.find({ _id: { $in: validUserIds } }).session(session);
    const existingUserIds = existingUsers.map(user => user._id.toString());
    const nonExistentUserIds = validUserIds.filter(id => !existingUserIds.includes(id));
    
    if (nonExistentUserIds.length > 0) {
      await rollback();
      return res.status(400).json({
        success: false,
        message: 'One or more user IDs do not exist',
        data: {
          invalidUserIds: nonExistentUserIds
        }
      });
    }

    // Remove creator from the list (if included)
    const filteredUserIds = validUserIds.filter(id => 
      id !== req.user._id.toString()
    );

    // Check if any users remain to be added after filtering
    if (filteredUserIds.length === 0) {
      await rollback();
      return res.status(400).json({
        success: false,
        message: 'No valid users to add (creator cannot be added as a user)',
        data: null
      });
    }

    // Convert apartment members and creator to string array for comparison
    const apartmentMembers = apartment.members.map(id => id.toString());
    apartmentMembers.push(apartment.creator.toString()); // Include creator
    
    // Identify users who are not apartment members yet
    const newToApartment = filteredUserIds.filter(id => !apartmentMembers.includes(id));
    
    // Adding room users can also add them to the apartment, so enforce the
    // resident allowance and create explicit unit memberships.
    if (newToApartment.length > 0) {
      const limit = await SubscriptionLimiter.canAddResident(apartment._id, newToApartment.length);
      if (!limit.canAssign) {
        await rollback();
        return res.status(403).json({
          success: false,
          message: limit.message,
          code: 'LIMIT_REACHED',
          current: limit.current,
          pendingInvites: limit.pendingInvites,
          limits: { membersPerApartment: limit.limit },
          billingAccount: limit.billingAccount,
          data: null
        });
      }

      // Add users to apartment members
      apartment.members = [...apartment.members, ...newToApartment.map(id => new mongoose.Types.ObjectId(id))];
      await apartment.save({ session });
      
      // Update users' apartments array
      for (const userId of newToApartment) {
        await User.findByIdAndUpdate(
          userId,
          { $addToSet: { apartments: apartment._id } },
          { session }
        );
      }
    }

    // Ensure every user in this room has an explicit unit membership, even if
    // they were already in the legacy members array.
    for (const userId of filteredUserIds) {
      await ApartmentMembership.updateOne(
        { apartment: apartment._id, user: userId },
        {
          $set: {
            role: 'resident',
            status: 'active',
            source: 'admin',
            invitedBy: req.user._id,
            joinedAt: new Date(),
            movedOutAt: undefined
          }
        },
        { upsert: true, session }
      );
    }

    // Convert existing room users to strings for comparison
    const existingRoomUsers = room.users.map(id => id.toString());

    // Find new users that aren't already in the room
    const newToRoom = filteredUserIds.filter(id => !existingRoomUsers.includes(id));

    // Check if there are any new users to add to the room
    if (newToRoom.length === 0) {
      await commit();
      return res.status(200).json({
        success: true,
        message: 'All valid users are already in the room',
        data: {
          room,
          addedToApartment: newToApartment,
          addedToRoom: []
        }
      });
    }

    // Add new users to room
    room.users = [...existingRoomUsers, ...newToRoom.map(id => new mongoose.Types.ObjectId(id))];

    // Save updated room
    const updatedRoom = await room.save({ session });

    // Commit the transaction
    await commit();

    // Return success response with detailed information
    return res.status(200).json({
      success: true,
      message: 'Users added successfully',
      data: {
        room: updatedRoom,
        addedToApartment: newToApartment,
        addedToRoom: newToRoom,
        apartmentUpdated: newToApartment.length > 0,
        stats: {
          addedToApartmentCount: newToApartment.length,
          addedToRoomCount: newToRoom.length,
          totalRoomUsers: updatedRoom.users.length
        }
      }
    });

  } catch (error) {
    await rollback();
    logger.error('Error adding users to room:', error);
    return res.status(500).json({
      success: false,
      message: 'Server error while adding users to room',
      error: process.env.NODE_ENV === 'production' ? 'Internal server error' : error.message
    });
  }
};