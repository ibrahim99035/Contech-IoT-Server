const mongoose = require('mongoose');
const User = require('../../../models/User');

// GET - Get user by ID with full details
const getUserById = async (req, res) => {
  try {
    // Without this guard a malformed id raises a CastError, which the local
    // catch below turns into a 500. It is a bad request, not a server fault.
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid user ID',
        code: 'INVALID_ID'
      });
    }

    const user = await User.findById(req.params.id)
      .select('-password -__v')
      .populate({
        path: 'apartments',
        select: '-creator -members',
        populate: {
          path: 'rooms',
          select: '-roomPassword -roomSecretHash -mqttProvisioningError -users -creator',
          populate: {
            select: '-componentNumber -users -creator',
            path: 'devices'
          }
        }
      })
      .populate('devices')
      .populate('tasks');

    if (!user) {
      return res.status(404).json({
        success: false,
        message: 'User not found'
      });
    }

    // User activity analysis
    const userAnalysis = {
      totalApartments: user.apartments.length,
      totalRooms: user.apartments.reduce((sum, apt) => sum + apt.rooms.length, 0),
      totalDevices: user.devices.length,
      totalTasks: user.tasks.length,
      activeTasks: user.tasks.filter(t => t.status === 'active').length,
      completedTasks: user.tasks.filter(t => t.status === 'completed').length,
      failedTasks: user.tasks.filter(t => t.status === 'failed').length,
      devicesByType: user.devices.reduce((acc, device) => {
        acc[device.type] = (acc[device.type] || 0) + 1;
        return acc;
      }, {}),
      lastActivity: user.updatedAt,
      accountAge: Math.floor((Date.now() - user.createdAt) / (1000 * 60 * 60 * 24)) + ' days'
    };

    res.json({
      success: true,
      data: user,
      analysis: userAnalysis
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: 'Error fetching user',
      error: error.message
    });
  }
};

module.exports = getUserById;