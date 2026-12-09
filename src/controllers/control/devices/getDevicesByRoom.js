const logger = require('../../../config/logger');
/**
 * Device Controller - handles retrieval of devices by room
 * @module controllers/DeviceController
 */

const Device = require('../../../models/Device');
const Room = require('../../../models/Room');
const mongoose = require('mongoose');
const accessService = require('../../../services/accessService');

/**
 * Retrieves devices belonging to a specific room that the user has access to
 * 
 * @async
 * @function getDevicesByRoom
 * @param {Object} req - Express request object
 * @param {Object} req.params - Route parameters
 * @param {string} req.params.roomId - ID of the room to fetch devices from
 * @param {Object} req.user - Authenticated user information
 * @param {Object} res - Express response object
 * @returns {Object} JSON response with devices data or error message
 */
exports.getDevicesByRoom = async (req, res) => {
  try {
    // Get roomId from params instead of query
    const roomId = req.params.roomId || req.query.roomId;
    
    if (!roomId) {
      return res.status(400).json({
        success: false,
        message: 'Room ID is required',
        code: 'MISSING_ROOM_ID'
      });
    }

    // Validate room ID format
    if (!mongoose.Types.ObjectId.isValid(roomId)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid room ID format',
        code: 'INVALID_ID_FORMAT'
      });
    }

    // Check authentication
    if (!req.user?._id) {
      return res.status(401).json({
        success: false,
        message: 'Authentication required',
        code: 'UNAUTHORIZED'
      });
    }

    // Find the requested room
    const room = await Room.findById(roomId).populate('creator', 'name email');
    if (!room) {
      return res.status(404).json({
        success: false,
        message: 'Room not found',
        code: 'ROOM_NOT_FOUND'
      });
    }

    // Check access through the central layer.
    const access = req.roomAccess || await accessService.resolveRoomAccess(req.user, room._id);
    if (!access) {
      return res.status(403).json({
        success: false,
        message: 'Access denied: you cannot view devices in this room',
        code: 'ACCESS_DENIED'
      });
    }

    // Managers see every device in the room. Residents only see devices they
    // are explicitly assigned to.
    const canSeeAll = accessService.hasPermission(
      access,
      accessService.PERMISSIONS.DEVICE_CONTROL_ALL
    ) || Boolean(access.orgRole) ||
      ['owner', 'manager', 'viewer'].includes(access.unitRole);
    const deviceFilter = { room: roomId };
    if (!canSeeAll) {
      deviceFilter.$or = [
        { users: req.user._id },
        { creator: req.user._id }
      ];
    }

    const devices = await Device.find(deviceFilter)
      .populate('creator', 'name email')
      .populate('users', 'name email')
      .lean();

    // Get used orders from devices
    const usedOrders = devices.map(device => device.order);
    
    // Generate array of available orders (1-6 minus used orders)
    const allOrders = [1, 2, 3, 4, 5, 6];
    const availableOrders = allOrders.filter(order => !usedOrders.includes(order));

    // Return success response with devices data
    res.status(200).json({
      success: true,
      message: 'Devices retrieved successfully',
      data: {
        room: {
          _id: room._id,
          name: room.name,
          creator: room.creator,
          accessRole: access.roleName
        },
        devices: devices.map(device => ({
          _id: device._id,
          name: device.name,
          type: device.type,
          status: device.status,
          isOnline: device.isOnline,
          order: device.order,
          componentNumber: device.componentNumber,
          creator: device.creator,
          users: device.users,
          createdAt: device.createdAt,
          updatedAt: device.updatedAt
        })),
        count: devices.length,
        availableOrders: availableOrders
      }
    });
  } catch (error) {
    logger.error('Error in getDevicesByRoom:', error);
    // Return error response
    res.status(500).json({
      success: false,
      message: 'Error fetching devices',
      error: error.message,
      code: 'SERVER_ERROR'
    });
  }
};