const Device = require('../../../models/Device');
const mongoose = require('mongoose');
const accessService = require('../../../services/accessService');

exports.updateDeviceName = async (req, res) => {
  try {
    const { name } = req.body;
    const deviceId = req.params.id;

    // Validate the device ID
    if (!mongoose.Types.ObjectId.isValid(deviceId)) {
      return res.status(400).json({ message: 'Invalid device ID' });
    }

    const device = await Device.findById(deviceId).lean();
    if (!device) {
      return res.status(404).json({ message: 'Device not found' });
    }

    const access = req.deviceAccess || await accessService.resolveDeviceAccess(req.user, device._id);
    if (!access || !accessService.hasPermission(access, accessService.PERMISSIONS.DEVICE_MANAGE)) {
      return res.status(403).json({ message: 'You do not have permission to update this device' });
    }

    // Update the device name
    const updatedDevice = await Device.findByIdAndUpdate(deviceId, { name }, { new: true });

    // Return the updated device
    res.json(updatedDevice);
  } catch (error) {
    res.status(500).json({ message: 'Error updating device name', error: error.message });
  }
};