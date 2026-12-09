const Apartment = require('../../../models/Apartment');
const ApartmentMembership = require('../../../models/ApartmentMembership');
const Invitation = require('../../../models/Invitation');
const User = require('../../../models/User');
const Room = require('../../../models/Room');
const Device = require('../../../models/Device');
const mongoose = require('mongoose');
const accessService = require('../../../services/accessService');
const auditService = require('../../../services/auditService');

exports.deleteApartment = async (req, res) => {
  let session = null;
  let useTransaction = false;
  let deletedApartment = null;

  try {
    const apartmentId = req.params.id;

    if (!mongoose.Types.ObjectId.isValid(apartmentId)) {
      return res.status(400).json({ message: 'Invalid apartment ID' });
    }

    try {
      session = await mongoose.startSession();
      session.startTransaction();
      useTransaction = true;
    } catch (e) {
      session = null;
      useTransaction = false;
    }

    const apartment = await Apartment.findById(apartmentId);
    if (!apartment) {
      if (useTransaction && session) {
        await session.abortTransaction();
        session.endSession();
      }
      return res.status(404).json({ message: 'Apartment not found' });
    }

    const access = req.apartmentAccess ||
      await accessService.resolveApartmentAccess(req.user, apartment._id);
    if (!access ||
      !accessService.hasPermission(access, accessService.PERMISSIONS.UNIT_DELETE)) {
      if (useTransaction && session) {
        await session.abortTransaction();
        session.endSession();
      }
      return res.status(403).json({ message: 'You do not have permission to delete this apartment' });
    }

    if (apartment.organization) {
      const activeResidents = await ApartmentMembership.countDocuments({
        apartment: apartment._id,
        status: 'active',
        role: { $in: ['owner', 'resident'] }
      });
      if (activeResidents > 0 && String(req.query.force) !== 'true') {
        if (useTransaction && session) {
          await session.abortTransaction();
          session.endSession();
        }
        return res.status(409).json({
          success: false,
          message: 'This unit still has active residents. Move them out or pass force=true after confirming.',
          code: 'UNIT_HAS_RESIDENTS'
        });
      }
    }

    deletedApartment = apartment;
    const rooms = await Room.find({ apartment: apartmentId }).select('_id');
    const roomIds = rooms.map(room => room._id);

    if (useTransaction && session) {
      try {
        await Device.deleteMany({ room: { $in: roomIds } }, { session });
        await Room.deleteMany({ apartment: apartmentId }, { session });
        await ApartmentMembership.deleteMany({ apartment: apartmentId }, { session });
        await Invitation.deleteMany({ apartment: apartmentId }, { session });
        await User.updateMany({ apartments: apartmentId }, { $pull: { apartments: apartmentId } }, { session });
        await Apartment.deleteOne({ _id: apartmentId }, { session });
        await session.commitTransaction();
        session.endSession();
      } catch (txError) {
        if (session.inTransaction()) await session.abortTransaction();
        session.endSession();
        await Device.deleteMany({ room: { $in: roomIds } });
        await Room.deleteMany({ apartment: apartmentId });
        await ApartmentMembership.deleteMany({ apartment: apartmentId });
        await Invitation.deleteMany({ apartment: apartmentId });
        await User.updateMany({ apartments: apartmentId }, { $pull: { apartments: apartmentId } });
        await Apartment.deleteOne({ _id: apartmentId });
      }
    } else {
      await Device.deleteMany({ room: { $in: roomIds } });
      await Room.deleteMany({ apartment: apartmentId });
      await ApartmentMembership.deleteMany({ apartment: apartmentId });
      await Invitation.deleteMany({ apartment: apartmentId });
      await User.updateMany({ apartments: apartmentId }, { $pull: { apartments: apartmentId } });
      await Apartment.deleteOne({ _id: apartmentId });
    }

    if (deletedApartment.organization) {
      await auditService.record({
        organization: deletedApartment.organization,
        actor: req.user._id,
        action: 'unit.deleted',
        targetType: 'apartment',
        targetId: deletedApartment._id,
        metadata: { name: deletedApartment.name, roomCount: roomIds.length, via: 'legacy-route' },
        req
      });
    }

    res.json({ message: 'Apartment deleted successfully' });
  } catch (error) {
    if (session && session.inTransaction()) {
      await session.abortTransaction();
      session.endSession();
    }
    res.status(500).json({ message: 'Error deleting apartment', error: error.message });
  }
};
