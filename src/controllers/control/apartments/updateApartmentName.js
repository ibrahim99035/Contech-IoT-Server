const Apartment = require('../../../models/Apartment');
const mongoose = require('mongoose');
const accessService = require('../../../services/accessService');

exports.updateApartmentName = async (req, res) => {
  try {
    const { apartmentId, name, unitLabel, address } = req.body;

    if (!req.user?._id) {
      return res.status(401).json({ message: 'Unauthorized access' });
    }

    if (!mongoose.Types.ObjectId.isValid(apartmentId)) {
      return res.status(400).json({ message: 'Invalid apartment ID' });
    }

    if (name !== undefined && (!name || name.trim().length === 0)) {
      return res.status(400).json({ message: 'Apartment name cannot be empty' });
    }

    const apartment = await Apartment.findById(apartmentId);
    if (!apartment) {
      return res.status(404).json({ message: 'Apartment not found' });
    }

    const access = req.apartmentAccess ||
      await accessService.resolveApartmentAccess(req.user, apartment._id);
    if (!access ||
      !accessService.hasPermission(access, accessService.PERMISSIONS.UNIT_UPDATE)) {
      return res.status(403).json({ message: 'You do not have permission to update this apartment' });
    }

    if (name !== undefined) apartment.name = name;
    if (unitLabel !== undefined) apartment.unitLabel = unitLabel || undefined;
    if (address !== undefined) apartment.address = address || undefined;
    await apartment.save();

    res.json({ message: 'Apartment name updated successfully', apartment });
  } catch (error) {
    res.status(500).json({ message: 'Error updating apartment name', error: error.message });
  }
};
