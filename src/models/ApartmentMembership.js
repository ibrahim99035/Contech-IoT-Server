const mongoose = require('mongoose');

/**
 * Unit-level membership. This is the source of truth for who can access a
 * specific apartment and in what role.
 *
 * Apartment.members[] remains a legacy access cache for the old mobile app.
 * It is kept in sync by the management controllers, but it is not used for
 * authorization once the access layer is active.
 */
const apartmentMembershipSchema = new mongoose.Schema({
  apartment: { type: mongoose.Schema.Types.ObjectId, ref: 'Apartment', required: true },
  user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  role: {
    type: String,
    enum: ['owner', 'manager', 'resident', 'viewer'],
    required: true
  },
  status: {
    type: String,
    enum: ['active', 'invited', 'suspended', 'moved_out'],
    default: 'active'
  },
  source: {
    type: String,
    enum: ['creator', 'invite', 'admin', 'legacy'],
    default: 'admin'
  },
  invitedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  joinedAt: { type: Date, default: Date.now },
  movedOutAt: { type: Date }
}, { timestamps: true });

apartmentMembershipSchema.index({ apartment: 1, user: 1 }, { unique: true });
apartmentMembershipSchema.index({ user: 1, status: 1 });
apartmentMembershipSchema.index({ apartment: 1, role: 1, status: 1 });

module.exports = mongoose.model('ApartmentMembership', apartmentMembershipSchema);
