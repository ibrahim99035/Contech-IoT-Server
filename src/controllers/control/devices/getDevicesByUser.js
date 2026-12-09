const logger = require('../../../config/logger');
/**
 * Device Controller - handles retrieval of devices by user
 * @module controllers/DeviceController
 */

const Device = require('../../../models/Device');
const Apartment = require('../../../models/Apartment');
const ApartmentMembership = require('../../../models/ApartmentMembership');
const OrganizationMember = require('../../../models/OrganizationMember');
const Room = require('../../../models/Room');
const mongoose = require('mongoose');

/**
 * Retrieves all devices the authenticated user has access to
 * 
 * @async
 * @function getDevicesByUser
 * @param {Object} req - Express request object
 * @param {Object} req.user - Authenticated user information
 * @param {Object} res - Express response object
 * @returns {Object} JSON response with devices data or error message
 */
exports.getDevicesByUser = async (req, res) => {
  try {
    // Ensure the user is authenticated
    const userId = req.user?._id;

    if (!userId) {
      return res.status(401).json({
        success: false,
        message: 'Authentication required',
        code: 'UNAUTHORIZED'
      });
    }

    // Validate the ObjectId format
    if (!mongoose.Types.ObjectId.isValid(userId)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid user ID format',
        code: 'INVALID_ID_FORMAT'
      });
    }

    // Personal devices use the access array. Organization staff and unit
    // managers can see all devices in units they manage.
    const deviceOr = [{ users: userId }, { creator: userId }];

    const orgMemberships = await OrganizationMember.find({
      user: userId,
      status: 'active'
    }).select('organization');
    if (orgMemberships.length > 0) {
      const orgIds = orgMemberships.map(membership => membership.organization);
      const apartments = await Apartment.find({ organization: { $in: orgIds } }).select('_id');
      const rooms = await Room.find({
        apartment: { $in: apartments.map(apartment => apartment._id) }
      }).select('_id');
      if (rooms.length > 0) {
        deviceOr.push({ room: { $in: rooms.map(room => room._id) } });
      }
    }

    const managedMemberships = await ApartmentMembership.find({
      user: userId,
      status: 'active',
      role: { $in: ['owner', 'manager', 'viewer'] }
    }).select('apartment');
    if (managedMemberships.length > 0) {
      const rooms = await Room.find({
        apartment: { $in: managedMemberships.map(membership => membership.apartment) }
      }).select('_id');
      if (rooms.length > 0) {
        deviceOr.push({ room: { $in: rooms.map(room => room._id) } });
      }
    }

    const devices = await Device.find({ $or: deviceOr })
      .populate('room', 'name apartment') // Optionally: .populate({ path: 'room', populate: { path: 'apartment', select: 'name' } })
      .populate('creator', 'name email')
      .populate('users', 'name email')
      .lean();

    // Return structured response
    res.status(200).json({
      success: true,
      message: 'Devices retrieved successfully',
      data: devices.map(device => ({
        _id: device._id,
        name: device.name,
        type: device.type,
        status: device.status,
        isOnline: device.isOnline,
        active: device.active,
        order: device.order,
        componentNumber: device.componentNumber,
        room: device.room,
        creator: device.creator,
        users: device.users,
        createdAt: device.createdAt,
        updatedAt: device.updatedAt
      }))
    });
  } catch (error) {
    logger.error('Error in getDevicesByUser:', error);
    res.status(500).json({
      success: false,
      message: 'Error fetching user devices',
      error: error.message,
      code: 'SERVER_ERROR'
    });
  }
};
