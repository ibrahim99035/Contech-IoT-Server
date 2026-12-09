const mongoose = require('mongoose');
const Apartment = require('../../../models/Apartment');
const ApartmentMembership = require('../../../models/ApartmentMembership');
const User = require('../../../models/User');

exports.getApartmentMembers = async (req, res) => {
  try {
    const apartmentId = req.params.id;

    if (!mongoose.Types.ObjectId.isValid(apartmentId)) {
      return res.status(400).json({ message: 'Invalid apartment ID' });
    }

    const apartment = await Apartment.findById(apartmentId)
      .select('creator members')
      .lean();

    if (!apartment) {
      return res.status(404).json({ message: 'Apartment not found' });
    }

    const memberships = await ApartmentMembership.find({
      apartment: apartmentId,
      status: 'active'
    })
      .populate('user', 'name email')
      .lean();

    if (memberships.length > 0) {
      const seen = new Set();
      const members = [];

      for (const membership of memberships) {
        if (!membership.user) continue;
        const id = String(membership.user._id);
        if (seen.has(id)) continue;
        seen.add(id);
        members.push({
          _id: membership.user._id,
          name: membership.user.name,
          email: membership.user.email,
          role: membership.role,
          membershipId: membership._id,
          status: membership.status
        });
      }

      // Defensive fallback for legacy apartments where the creator was not
      // included in the backfill yet.
      if (!seen.has(String(apartment.creator))) {
        const creator = await User.findById(apartment.creator).select('name email').lean();
        if (creator) {
          members.unshift({
            _id: creator._id,
            name: creator.name,
            email: creator.email,
            role: 'owner',
            status: 'active'
          });
        }
      }

      return res.json({
        apartmentId,
        accessRole: req.apartmentAccess ? req.apartmentAccess.roleName : undefined,
        members
      });
    }

    // Legacy fallback before ApartmentMembership backfill.
    const users = await User.find(
      { _id: { $in: [apartment.creator, ...apartment.members] } },
      'name email'
    ).lean();

    const members = users.map(user => ({
      _id: user._id,
      name: user.name,
      email: user.email,
      role: user._id.equals(apartment.creator) ? 'owner' : 'resident'
    }));

    return res.json({ apartmentId, members });
  } catch (error) {
    res.status(500).json({ message: 'Error fetching apartment members', error: error.message });
  }
};
