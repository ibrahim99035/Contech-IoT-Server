const logger = require('../../../config/logger');
const Apartment = require('../../../models/Apartment');
const ApartmentMembership = require('../../../models/ApartmentMembership');
const Room = require('../../../models/Room');
const Device = require('../../../models/Device');
const User = require('../../../models/User');
const mongoose = require('mongoose');
const accessService = require('../../../services/accessService');

exports.removeMember = async (req, res) => {
  try {
    const { apartmentId, memberId } = req.params;

    if (!mongoose.Types.ObjectId.isValid(apartmentId) || !mongoose.Types.ObjectId.isValid(memberId)) {
      return res.status(400).json({ message: 'Invalid apartment or member ID' });
    }

    const apartment = await Apartment.findById(apartmentId);
    if (!apartment) {
      return res.status(404).json({ message: 'Apartment not found' });
    }

    const access = req.apartmentAccess ||
      await accessService.resolveApartmentAccess(req.user, apartment._id);
    if (!access ||
      !accessService.hasPermission(access, accessService.PERMISSIONS.RESIDENT_MANAGE)) {
      return res.status(403).json({ message: 'You do not have permission to remove members' });
    }

    if (apartment.creator.equals(memberId)) {
      return res.status(403).json({ message: 'Cannot remove the creator from the apartment' });
    }

    if (!apartment.members.some(member => member.equals(memberId))) {
      return res.status(404).json({ message: 'Member not found in this apartment' });
    }

    apartment.members = apartment.members.filter(member => !member.equals(memberId));
    await apartment.save();

    await ApartmentMembership.updateOne(
      { apartment: apartment._id, user: memberId },
      {
        $set: {
          status: 'moved_out',
          movedOutAt: new Date()
        }
      }
    );

    const rooms = await Room.find({ apartment: apartmentId });
    for (const room of rooms) {
      room.users = room.users.filter(user => !user.equals(memberId));
      await room.save();

      await Device.updateMany(
        { room: room._id },
        { $pull: { users: memberId } }
      );
    }

    await User.updateOne({ _id: memberId }, { $pull: { apartments: apartment._id } });

    res.status(200).json({
      message: 'Member removed successfully from apartment, rooms, and devices',
      apartment: {
        id: apartment._id,
        name: apartment.name,
        membersCount: apartment.members.length
      }
    });
  } catch (error) {
    logger.error('Error removing member:', error);
    res.status(500).json({
      message: 'Error removing member from apartment',
      error: error.message
    });
  }
};
