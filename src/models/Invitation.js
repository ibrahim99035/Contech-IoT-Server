const mongoose = require('mongoose');

/**
 * Invitation for either organization staff or a unit resident.
 *
 * Only the SHA-256 hash of the single-use token is stored. Plaintext tokens
 * are returned once to the inviter (or emailed) and never persisted or logged.
 */
const invitationSchema = new mongoose.Schema({
  tokenHash: { type: String, required: true, unique: true },
  kind: { type: String, enum: ['organization', 'apartment'], required: true },
  organization: { type: mongoose.Schema.Types.ObjectId, ref: 'Organization' },
  apartment: { type: mongoose.Schema.Types.ObjectId, ref: 'Apartment' },
  email: { type: String, required: true, lowercase: true, trim: true },
  role: {
    type: String,
    enum: ['admin', 'manager', 'operator', 'viewer', 'owner', 'resident'],
    required: true
  },
  status: {
    type: String,
    enum: ['pending', 'accepted', 'revoked', 'expired'],
    default: 'pending'
  },
  invitedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  expiresAt: { type: Date, required: true },
  acceptedAt: { type: Date },
  acceptedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  revokedAt: { type: Date }
}, { timestamps: true });

invitationSchema.index({ email: 1, status: 1 });
invitationSchema.index({ organization: 1, status: 1 });
invitationSchema.index({ apartment: 1, status: 1 });
invitationSchema.index({ expiresAt: 1 });

module.exports = mongoose.model('Invitation', invitationSchema);
