const Device = require('../../../models/Device');
const mongoose = require('mongoose');
const crypto = require('crypto');
const accessService = require('../../../services/accessService');

exports.updateComponentNumber = async (req, res) => {
  try {
    const { componentNumber } = req.body;
    const deviceId = req.params.id;

    if (!mongoose.Types.ObjectId.isValid(deviceId)) {
      return res.status(400).json({ message: 'Invalid device ID' });
    }

    const device = await Device.findById(deviceId);
    if (!device) {
      return res.status(404).json({ message: 'Device not found' });
    }

    const access = req.deviceAccess || await accessService.resolveDeviceAccess(req.user, device._id);
    if (!access || !accessService.hasPermission(access, accessService.PERMISSIONS.DEVICE_MANAGE)) {
      return res.status(403).json({ message: 'You do not have permission to update this device.' });
    }

    // Hash the component number before saving
    device.componentNumber = crypto.createHash('sha256').update(componentNumber.trim()).digest('hex');
    await device.save();

    res.json({ message: 'Component number updated successfully', hashedComponentNumber: device.componentNumber });
  } catch (error) {
    res.status(500).json({ message: 'Error updating component number', error: error.message });
  }
};