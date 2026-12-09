const mongoose = require('mongoose');

/**
 * Staff membership in a landlord portfolio.
 *
 * Roles are organization-scoped, never global. `scope` is stored now so
 * property/unit-scoped managers can be added later without a schema
 * migration; v1 treats an omitted scope as "all".
 */
const organizationMemberSchema = new mongoose.Schema({
  organization: { type: mongoose.Schema.Types.ObjectId, ref: 'Organization', required: true },
  user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  role: {
    type: String,
    enum: ['owner', 'admin', 'manager', 'operator', 'viewer'],
    required: true
  },
  status: {
    type: String,
    enum: ['invited', 'active', 'suspended'],
    default: 'active'
  },
  source: {
    type: String,
    enum: ['creator', 'invite', 'admin'],
    default: 'admin'
  },
  scope: {
    type: {
      type: String,
      enum: ['all', 'properties', 'apartments'],
      default: 'all'
    },
    propertyIds: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Property' }],
    apartmentIds: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Apartment' }]
  },
  invitedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  joinedAt: { type: Date, default: Date.now },
  suspendedAt: { type: Date }
}, { timestamps: true });

organizationMemberSchema.index({ organization: 1, user: 1 }, { unique: true });
organizationMemberSchema.index({ user: 1, status: 1 });
organizationMemberSchema.index({ organization: 1, role: 1, status: 1 });
// There can be only one active owner per organization. Ownership transfer must
// run as a deliberate, audited operation.
organizationMemberSchema.index(
  { organization: 1 },
  {
    unique: true,
    partialFilterExpression: { role: 'owner', status: 'active' },
    name: 'one_active_owner_per_organization'
  }
);

module.exports = mongoose.model('OrganizationMember', organizationMemberSchema);
