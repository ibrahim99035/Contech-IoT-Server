const Apartment = require('../../../models/Apartment');
const ApartmentMembership = require('../../../models/ApartmentMembership');
const User = require('../../../models/User');
const mongoose = require('mongoose');
const SubscriptionLimiter = require('../../../utils/subscriptionLimiter');
const accessService = require('../../../services/accessService');
const { supportsTransactions } = require('../../../utils/transactionSupport');
const logger = require('../../../config/logger');

exports.assignMembers = async (req, res) => {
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

    const { apartmentId, members } = req.body;
    if (!mongoose.Types.ObjectId.isValid(apartmentId)) {
      await rollback();
      return res.status(400).json({ message: 'Invalid apartment ID' });
    }

    const apartment = await Apartment.findById(apartmentId).session(session);
    if (!apartment) {
      await rollback();
      return res.status(404).json({ message: 'Apartment not found' });
    }

    const access = req.apartmentAccess ||
      await accessService.resolveApartmentAccess(req.user, apartment._id);
    if (!access ||
      !accessService.hasPermission(access, accessService.PERMISSIONS.RESIDENT_MANAGE)) {
      await rollback();
      return res.status(403).json({ message: 'You do not have permission to assign members' });
    }

    const requestedIds = [...new Set((Array.isArray(members) ? members : []).map(String))]
      .filter(id => mongoose.Types.ObjectId.isValid(id));

    const validMembers = await User.find({ _id: { $in: requestedIds } })
      .select('_id')
      .session(session);
    const validMemberIds = validMembers.map(user => user._id);
    const existingIds = new Set(apartment.members.map(id => String(id)));
    const newMemberIds = validMemberIds.filter(id => !existingIds.has(String(id)));

    // Enforce the membership limit against only the new unique members.
    const result = await SubscriptionLimiter.canAddResident(apartmentId, newMemberIds.length);
    if (!result.canAssign) {
      await rollback();
      logger.warn('Member limit reached on assignment', {
        apartmentId,
        current: result.current,
        pendingInvites: result.pendingInvites,
        limit: result.limit
      });
      return res.status(403).json({
        success: false,
        message: result.message,
        code: 'LIMIT_REACHED',
        current: result.current,
        pendingInvites: result.pendingInvites,
        limits: { membersPerApartment: result.limit },
        billingAccount: result.billingAccount
      });
    }

    if (newMemberIds.length === 0) {
      await commit();
      return res.json({ message: 'Members assigned successfully', apartment });
    }

    apartment.members = [...new Set([...apartment.members, ...newMemberIds])];
    await apartment.save({ session });

    for (const memberId of newMemberIds) {
      await ApartmentMembership.updateOne(
        { apartment: apartment._id, user: memberId },
        {
          $set: {
            role: 'resident',
            status: 'active',
            source: 'admin',
            invitedBy: req.user._id,
            joinedAt: new Date(),
            movedOutAt: undefined
          }
        },
        { upsert: true, session }
      );
      await User.updateOne(
        { _id: memberId },
        { $addToSet: { apartments: apartment._id } },
        { session }
      );
    }

    await commit();

    logger.info('Members assigned to apartment', { apartmentId, count: newMemberIds.length });
    res.json({ message: 'Members assigned successfully', apartment });
  } catch (error) {
    await rollback();
    logger.error('Error assigning members', { error: error.message });
    res.status(500).json({ message: 'Error assigning members', error: error.message });
  }
};
