const logger = require('../../config/logger');
/**
 * User Deletion Controller - handles deletion of user accounts
 * @module controllers/UserDeletionController
 */

const User = require('../../models/User');
const Device = require('../../models/Device');
const Task = require('../../models/Task');
const Apartment = require('../../models/Apartment');
const ApartmentMembership = require('../../models/ApartmentMembership');
const Organization = require('../../models/Organization');
const OrganizationMember = require('../../models/OrganizationMember');
const Invitation = require('../../models/Invitation');
const Room = require('../../models/Room');
const mongoose = require('mongoose');
const { supportsTransactions } = require('../../utils/transactionSupport');

/**
 * Delete user account and cleanup related data
 * 
 * @async
 * @function deleteMyAccount
 * @param {Object} req - Express request object
 * @param {Object} req.user - Authenticated user information
 * @param {Object} res - Express response object
 * @returns {Object} JSON response with success message or error
 */
exports.deleteMyAccount = async (req, res) => {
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
    // Standalone MongoDB does not support transactions. Only use a session when
    // the deployment is a replica set / sharded cluster; otherwise write without
    // a session so local development and tests keep working.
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
    // Check authentication
    if (!req.user?._id) {
      await rollback();
      return res.status(401).json({
        success: false,
        message: 'Authentication required',
        code: 'UNAUTHORIZED'
      });
    }

    const userId = req.user._id;
    
    // Find the user to ensure they exist
    const user = await User.findById(userId);
    if (!user) {
      await rollback();
      return res.status(404).json({
        success: false,
        message: 'User not found',
        code: 'USER_NOT_FOUND'
      });
    }

    // An active portfolio must be transferred or archived before its owner can
    // delete their account. Silently orphaning a landlord portfolio would break
    // billing and every unit's authorization chain.
    const ownedOrganizations = await Organization.find({
      owner: userId,
      status: 'active'
    }).select('name');
    if (ownedOrganizations.length > 0) {
      await rollback();
      return res.status(409).json({
        success: false,
        message: 'Transfer ownership or archive your portfolio before deleting your account.',
        code: 'ORGANIZATION_OWNERSHIP_TRANSFER_REQUIRED',
        organizations: ownedOrganizations.map(org => ({ _id: org._id, name: org.name }))
      });
    }

    // Clean up device references
    // 1. Remove user from the users array in devices
    await Device.updateMany(
      { users: userId },
      { $pull: { users: userId } },
      { session }
    );

    // 2. Handle devices created by this user
    // Get all devices created by the user
    const userCreatedDevices = await Device.find({ creator: userId });
    
    // For each device:
    for (const device of userCreatedDevices) {
      // If there are other users assigned to this device, transfer ownership to the first user
      if (device.users && device.users.length > 0) {
        // Find first user who is not the creator
        const newOwnerId = device.users.find(id => !id.equals(userId));
        if (newOwnerId) {
          device.creator = newOwnerId;
          await device.save({ session });
        } else {
          // If no other users, delete the device
          await Device.findByIdAndDelete(device._id, { session });
        }
      } else {
        // No other users, delete the device
        await Device.findByIdAndDelete(device._id, { session });
      }
    }

    // Clean up tasks
    // 1. Remove user from assigned tasks
    await Task.updateMany(
      { assignedTo: userId },
      { $pull: { assignedTo: userId } },
      { session }
    );
    
    // 2. Handle tasks created by this user - mark them as 'system' created or delete
    await Task.updateMany(
      { creator: userId },
      { $set: { creator: null, createdBy: 'Deleted User' } },
      { session }
    );

    // Clean up apartments the user owns or belongs to. Apartment.creator is the
    // real ownership field; the old code incorrectly looked for apartment.owner.
    const userApartments = await Apartment.find({
      $or: [{ creator: userId }, { members: userId }]
    });

    for (const apartment of userApartments) {
      // Organization units belong to the portfolio, not to the manager. Never
      // delete or transfer them as personal property when a manager leaves.
      if (apartment.organization) {
        const organization = await Organization.findById(apartment.organization).select('owner');
        if (String(apartment.creator) === String(userId) && organization) {
          apartment.creator = organization.owner;
        }
        apartment.members = apartment.members.filter(
          id => String(id) !== String(userId)
        );
        await apartment.save({ session });

        await ApartmentMembership.updateOne(
          { apartment: apartment._id, user: userId },
          { $set: { status: 'moved_out', movedOutAt: new Date() } },
          { session }
        );

        const rooms = await Room.find({ apartment: apartment._id }).select('_id');
        const roomIds = rooms.map(room => room._id);
        await Room.updateMany(
          { apartment: apartment._id },
          { $pull: { users: userId } },
          { session }
        );
        if (roomIds.length > 0) {
          await Device.updateMany(
            { room: { $in: roomIds } },
            { $pull: { users: userId } },
            { session }
          );
        }
        continue;
      }

      if (String(apartment.creator) === String(userId)) {
        const otherMemberships = await ApartmentMembership.find({
          apartment: apartment._id,
          user: { $ne: userId },
          status: 'active'
        }).sort({ role: 1, joinedAt: 1 });

        if (otherMemberships.length > 0) {
          // Transfer the personal unit to an existing member.
          const newOwner = otherMemberships[0];
          apartment.creator = newOwner.user;
          apartment.members = apartment.members.filter(
            id => String(id) !== String(userId)
          );
          await apartment.save({ session });
          newOwner.role = 'owner';
          newOwner.joinedAt = newOwner.joinedAt || new Date();
          await newOwner.save({ session });
        } else {
          // No one else has access: remove the unit and its dependent records.
          const rooms = await Room.find({ apartment: apartment._id }).select('_id');
          const roomIds = rooms.map(room => room._id);
          await Device.deleteMany({ room: { $in: roomIds } }, { session });
          await Room.deleteMany({ apartment: apartment._id }, { session });
          await ApartmentMembership.deleteMany({ apartment: apartment._id }, { session });
          await Invitation.deleteMany({ apartment: apartment._id }, { session });
          await Apartment.findByIdAndDelete(apartment._id, { session });
        }
      } else {
        // User is a resident/manager of someone else's unit: revoke access.
        apartment.members = apartment.members.filter(
          id => String(id) !== String(userId)
        );
        await apartment.save({ session });

        await ApartmentMembership.updateOne(
          { apartment: apartment._id, user: userId },
          { $set: { status: 'moved_out', movedOutAt: new Date() } },
          { session }
        );

        const rooms = await Room.find({ apartment: apartment._id }).select('_id');
        const roomIds = rooms.map(room => room._id);
        await Room.updateMany(
          { apartment: apartment._id },
          { $pull: { users: userId } },
          { session }
        );
        if (roomIds.length > 0) {
          await Device.updateMany(
            { room: { $in: roomIds } },
            { $pull: { users: userId } },
            { session }
          );
        }
      }
    }

    // Revoke non-owner portfolio memberships and pending invitations. Owner
    // portfolios were handled by the guard above.
    await OrganizationMember.deleteMany({ user: userId }, { session });
    await ApartmentMembership.updateMany(
      { user: userId, status: 'active' },
      { $set: { status: 'moved_out', movedOutAt: new Date() } },
      { session }
    );
    await Invitation.updateMany(
      { invitedBy: userId, status: 'pending' },
      { $set: { status: 'revoked', revokedAt: new Date() } },
      { session }
    );

    // Finally, delete the user account
    await User.findByIdAndDelete(userId, { session });

    // Commit the transaction
    await commit();

    // Return success response
    res.status(200).json({
      success: true,
      message: 'Your account has been successfully deleted'
    });
  } catch (error) {
    await rollback();

    logger.error('Error deleting user account:', error);
    res.status(500).json({
      success: false,
      message: 'Error deleting user account',
      error: error.message,
      code: 'SERVER_ERROR'
    });
  }
};