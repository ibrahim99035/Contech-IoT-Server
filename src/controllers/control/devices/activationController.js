const Device = require('../../../models/Device');
const accessService = require('../../../services/accessService');
const logger = require('../../../config/logger');

/**
 * Toggle the activation status of a device.
 *
 * @param {Object} req - Express request object. Should have a deviceId in the parameters.
 * @param {Object} res - Express response object.
 * @returns {Promise<void>}
 */
exports.toggleActivation = async (req, res) => {
  try {
    const { deviceId } = req.params;
    const requestingUserId = req.user._id;

    if (!deviceId) {
      return res.status(400).json({
        success: false,
        message: 'Device ID is required'
      });
    }

    const device = await Device.findById(deviceId);

    if (!device) {
      logger.warn('Activation: device not found', { deviceId });
      return res.status(404).json({
        success: false,
        message: 'Device not found'
      });
    }

    // Access control through the central layer.
    const access = req.deviceAccess ||
      await accessService.resolveDeviceAccess(req.user, device._id);
    if (!access || !accessService.hasPermission(access, accessService.PERMISSIONS.DEVICE_MANAGE)) {
      logger.warn('Activation: unauthorized attempt', {
        deviceId,
        requestingUserId: String(requestingUserId)
      });
      return res.status(403).json({
        success: false,
        message: 'Unauthorized: you cannot change this device activation status.'
      });
    }

    // Toggle the activation status
    device.activated = !device.activated;
    await device.save();

    logger.info('Device activation status toggled', {
      deviceId: device._id,
      name: device.name,
      activated: device.activated
    });

    res.status(200).json({
      success: true,
      message: 'Device activation status toggled successfully',
      data: {
        deviceId: device._id,
        name: device.name,
        activated: device.activated,
      },
    });
  } catch (error) {
    logger.error('Error toggling device activation', { error: error.message });
    res.status(500).json({
      success: false,
      message: 'Failed to toggle device activation',
      error: process.env.NODE_ENV === 'production' ? 'Internal server error' : error.message
    });
  }
};
